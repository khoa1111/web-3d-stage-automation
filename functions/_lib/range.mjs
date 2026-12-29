export function parseRange(header, size) {
  if (header == null) return null;
  if (!Number.isSafeInteger(size) || size < 0) return false;
  const s = String(header).trim();
  if (s.includes(',')) return false;
  const m = s.match(/^bytes=(.+)$/i);
  if (!m) return false;
  const spec = m[1];
  const suf = spec.match(/^-(\d+)$/);
  if (suf) {
    const n = Number(suf[1]);
    if (!Number.isSafeInteger(n) || n === 0) return false;
    const off = Math.max(0, size - n);
    const len = size - off;
    return len > 0 ? { offset: off, length: len } : false;
  }
  const rng = spec.match(/^(\d+)-(\d*)$/);
  if (!rng) return false;
  const start = Number(rng[1]);
  if (!Number.isSafeInteger(start) || start >= size) return false;
  if (rng[2] === '') return { offset: start, length: size - start };
  const end = Number(rng[2]);
  if (!Number.isSafeInteger(end) || end < start) return false;
  const last = Math.min(end, size - 1);
  return { offset: start, length: last - start + 1 };
}
