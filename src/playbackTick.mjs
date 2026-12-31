export function requestPlaybackTick(fn) {
  let rafId, timerId, done = false;

  const finish = (fallback) => {
    if (done) return;
    done = true;
    cancelAnimationFrame(rafId);
    clearTimeout(timerId);
    fn(fallback);
  };

  rafId = requestAnimationFrame(() => finish(false));

  if (typeof document !== "undefined" && !document.hidden) {
    timerId = setTimeout(() => {
      if (!document.hidden) finish(true);
    }, 30);
  }

  return () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(rafId);
    clearTimeout(timerId);
  };
}
