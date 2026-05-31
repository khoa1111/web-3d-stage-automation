// R2-backed metadata helpers.
//
// Each save has a `saves/<slug>/meta.json` object:
//   { slug, name, enabled, created_at, updated_at, size_bytes, asset_count,
//     views, daily_views: { 'YYYY-MM-DD': N, ... } }
//
// `daily_views` is trimmed to the last 90 days on every write to cap growth.

export async function getMeta(env, slug) {
  const obj = await env.BUCKET.get(`saves/${slug}/meta.json`);
  if (!obj) return null;
  try { return JSON.parse(await obj.text()); } catch { return null; }
}

export async function putMeta(env, slug, meta) {
  // Trim daily_views older than 90 days to keep the object small.
  if (meta.daily_views) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    for (const day of Object.keys(meta.daily_views)) {
      if (day < cutoffStr) delete meta.daily_views[day];
    }
  }
  await env.BUCKET.put(`saves/${slug}/meta.json`, JSON.stringify(meta), {
    httpMetadata: { contentType: 'application/json' },
  });
}

// Returns an array of all meta objects, sorted by updated_at desc.
export async function listAllMeta(env) {
  const listed = await env.BUCKET.list({ prefix: 'saves/', delimiter: '/' });
  const metas = [];
  for (const prefix of listed.delimitedPrefixes || []) {
    // prefix looks like "saves/my-slug/"
    const slug = prefix.slice('saves/'.length, -1);
    if (!slug) continue;
    const meta = await getMeta(env, slug);
    if (meta) metas.push(meta);
  }
  metas.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  return metas;
}

// Increment view count for a slug (called in waitUntil, best-effort).
export async function trackView(env, slug) {
  const meta = await getMeta(env, slug);
  if (!meta) return;
  meta.views = (meta.views || 0) + 1;
  if (!meta.daily_views) meta.daily_views = {};
  const day = new Date().toISOString().slice(0, 10);
  meta.daily_views[day] = (meta.daily_views[day] || 0) + 1;
  await putMeta(env, slug, meta);
}
