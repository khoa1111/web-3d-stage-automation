// R2-backed metadata helpers.
//
// Each save has a `saves/<slug>/meta.json` object:
//   { slug, name, enabled, created_at, updated_at, last_access, size_bytes,
//     asset_count, thumb, views, daily_views: { 'YYYY-MM-DD': N, ... } }
//
// `daily_views` is trimmed to the last 90 days on every write to cap growth.
//
// Retention lifecycle (see RETENTION_DAYS / WARN_*): a project that hasn't been
// accessed for 3 months is auto-deleted along with its stored data. Two earlier
// thresholds drive admin warnings (orange at 2 months, red 7 days before
// deletion). "Access" = a public view of /<slug> (last_access), falling back to
// created_at for never-viewed saves.

// Days of inactivity before a project (and its data) is automatically removed.
export const RETENTION_DAYS = 90;          // 3 months
// Inactivity at which the admin name turns orange (a deletion date is shown).
export const WARN_ORANGE_DAYS = 60;        // 2 months
// Inactivity at which the admin name turns red (within 7 days of deletion).
export const WARN_RED_DAYS = RETENTION_DAYS - 7; // 83 days

const DAY_MS = 24 * 60 * 60 * 1000;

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

// Increment view count for a slug (called in waitUntil, best-effort). Also
// stamps last_access so the retention clock resets on every real visit.
export async function trackView(env, slug) {
  const meta = await getMeta(env, slug);
  if (!meta) return;
  meta.views = (meta.views || 0) + 1;
  if (!meta.daily_views) meta.daily_views = {};
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  meta.daily_views[day] = (meta.daily_views[day] || 0) + 1;
  meta.last_access = now.toISOString();
  await putMeta(env, slug, meta);
}

// The reference timestamp for the retention clock: the last real access, or the
// creation time for a never-viewed save.
export function accessTime(meta) {
  return meta?.last_access || meta?.created_at || meta?.updated_at || null;
}

// Days since the project was last accessed (0 if unknown).
export function inactivityDays(meta, now = Date.now()) {
  const t = accessTime(meta);
  if (!t) return 0;
  const ms = now - new Date(t).getTime();
  return ms > 0 ? ms / DAY_MS : 0;
}

// ISO timestamp at which an inactive project will be auto-deleted.
export function deletionDate(meta) {
  const t = accessTime(meta);
  if (!t) return null;
  return new Date(new Date(t).getTime() + RETENTION_DAYS * DAY_MS).toISOString();
}

// Delete every R2 object under a save's prefix (data + meta).
export async function deleteSaveData(env, slug) {
  const listed = await env.BUCKET.list({ prefix: `saves/${slug}/` });
  for (const o of listed.objects) await env.BUCKET.delete(o.key);
}

// Remove every save that has been inactive for RETENTION_DAYS. Returns the list
// of deleted slugs. Safe to call from a cron schedule or lazily on admin list.
export async function purgeExpired(env, now = Date.now()) {
  const metas = await listAllMeta(env);
  const deleted = [];
  for (const meta of metas) {
    if (inactivityDays(meta, now) >= RETENTION_DAYS) {
      await deleteSaveData(env, meta.slug);
      deleted.push(meta.slug);
    }
  }
  return deleted;
}
