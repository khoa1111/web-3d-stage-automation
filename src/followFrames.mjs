// One subscription per texture. Legacy browsers continue to use the viewer's RAF loop.
export function followFrames(video, request) {
  if (typeof video?.requestVideoFrameCallback !== 'function' ||
      typeof video.cancelVideoFrameCallback !== 'function') return null;
  let stopped = false, id;
  function next() {
    if (stopped) return;
    id = video.requestVideoFrameCallback(next);
    request();
  }
  id = video.requestVideoFrameCallback(next);
  return () => {
    if (stopped) return;
    stopped = true;
    video.cancelVideoFrameCallback(id);
  };
}
