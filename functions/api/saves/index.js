// GET  /api/saves        list all saves (admin) with view counts + lifecycle
// GET  /api/saves/check  check slug/name availability (admin, for the Share UI)
// POST /api/saves        create a save (admin); writes the lean .fsp + meta and
//                        returns presigned R2 PUT URLs so the browser uploads
//                        large assets directly to R2 (bypassing the Worker).

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';
import {
  getMeta, putMeta, listAllMeta, purgeExpired, deletionDate,
  getSavesIndex, setSavesIndexEntry,
} from '../../_lib/meta.js';
import { presignPut, canPresign } from '../../_lib/r2presign.js';

// Upload limits. A single project may not exceed 700MB; across all projects no
// more than 2GB may be uploaded in a single calendar day (UTC). Deleting a
// project frees its bytes from the day's total (the cap is computed live from
// each project's created_at + size).
export const MAX_PROJECT_BYTES = 700 * 1024 * 1024;
export const MAX_DAILY_BYTES = 2 * 1024 * 1024 * 1024;

export async function handleSavesList(env, ctx) {
  // Opportunistic cleanup of projects past their retention window, so a stale
  // save never lingers even if the cron schedule isn't configured.
  if (ctx?.waitUntil) ctx.waitUntil(purgeExpired(env).catch(() => {}));
  else { try { await purgeExpired(env); } catch {} }

  const metas = await listAllMeta(env);
  const saves = metas.map(m => ({
    slug:        m.slug,
    name:        m.name,
    enabled:     m.enabled,
    created_at:  m.created_at,
    updated_at:  m.updated_at,
    last_access: m.last_access || null,
    size_bytes:  m.size_bytes,
    asset_count: m.asset_count,
    thumb:       m.thumb || null,
    views:       m.views || 0,
    deletion_date: deletionDate(m),
  }));
  const totalBytes = saves.reduce((sum, s) => sum + (Number(s.size_bytes) || 0), 0);
  return json({ saves, storage: { used_bytes: totalBytes, cap_bytes: 10 * 1024 * 1024 * 1024 } });
}

// Lightweight availability probe used by the Share dialog to keep the project
// name unique and warn before a publish collides on the slug.
export async function handleSavesCheck(request, env) {
  const url  = new URL(request.url);
  const slug = String(url.searchParams.get('slug') || '').trim().toLowerCase();
  const name = String(url.searchParams.get('name') || '').trim().toLowerCase();
  const ignore = String(url.searchParams.get('ignore') || '').trim().toLowerCase();

  // One index read instead of a get-per-slug scan.
  const idx = await getSavesIndex(env);
  const items = idx.items || {};

  let slugTaken = false;
  if (slug && slug !== ignore) slugTaken = !!items[slug];

  let nameTaken = false;
  if (name) {
    nameTaken = Object.entries(items).some(
      ([s, it]) => (it.name || '').trim().toLowerCase() === name && s !== ignore,
    );
  }
  return json({ slugTaken, nameTaken });
}

export async function handleSavesCreate(request, env) {
  if (!canPresign(env)) {
    return error('Server not configured for uploads (missing R2 S3 credentials).', 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return error('Expected a JSON body');
  }

  const slug   = String(body.slug || '').trim().toLowerCase();
  const name   = String(body.name || '').trim();
  const snap   = body.fsp;
  const assets = Array.isArray(body.assets) ? body.assets : [];
  const thumb  = typeof body.thumb === 'string' && body.thumb.startsWith('data:image')
    ? body.thumb.slice(0, 200000) // cap the inline thumbnail at ~200KB
    : null;

  if (!isValidSlug(slug)) return error('Invalid slug (use a-z, 0-9, hyphens; not a reserved word)');
  if (!name) return error('Name is required');
  if (!snap || !Array.isArray(snap.leds)) return error('Project file has no LED data');

  const existing = await getMeta(env, slug);
  if (existing) return error('That slug is already taken', 409);

  // Names must be unique across all saves (the Share UI enforces this too).
  // Read the aggregate index once instead of fetching every meta.
  const idx = await getSavesIndex(env);
  const items = idx.items || {};
  if (Object.values(items).some(it => (it.name || '').trim().toLowerCase() === name.toLowerCase())) {
    return error('That project name is already taken', 409);
  }

  const fspText = JSON.stringify(snap);
  const fspBytes = new TextEncoder().encode(fspText).length;

  // Total project size = the .fsp JSON + every declared asset's byte size.
  let assetBytes = 0;
  const validAssets = [];
  for (const a of assets) {
    const key = String(a?.key || '');
    if (!/^[\w.-]+$/.test(key)) continue;
    assetBytes += Math.max(0, Number(a.size) || 0);
    validAssets.push({ key });
  }
  const sizeBytes = fspBytes + assetBytes;

  // Enforce the per-project cap (700MB) before reserving anything.
  if (sizeBytes > MAX_PROJECT_BYTES) {
    return error(`Project too large (max ${Math.round(MAX_PROJECT_BYTES / (1024 * 1024))} MB)`, 413);
  }

  // Enforce the per-day total cap (2GB). Usage for "today" is the sum of every
  // existing project created today; a deleted project drops out automatically.
  const today = nowIso().slice(0, 10);
  const usedToday = Object.values(items)
    .filter(it => String(it.created_at || '').slice(0, 10) === today)
    .reduce((sum, it) => sum + (Number(it.size_bytes) || 0), 0);
  if (usedToday + sizeBytes > MAX_DAILY_BYTES) {
    return error(`Daily upload limit reached (max ${Math.round(MAX_DAILY_BYTES / (1024 * 1024 * 1024))} GB/day)`, 429);
  }

  // The .fsp is small JSON, so it goes straight through the Worker.
  await env.BUCKET.put(objectKey(slug, 'project.fsp'), fspText, {
    httpMetadata: { contentType: 'application/json' },
  });

  // Each declared asset gets a presigned PUT URL; the browser uploads to R2.
  const uploads = [];
  for (const { key } of validAssets) {
    uploads.push({ key, url: await presignPut(env, objectKey(slug, key), { expires: 3600 }) });
  }

  // Created disabled; the client enables it once every asset upload succeeds.
  const ts = nowIso();
  const meta = {
    slug, name, enabled: 0,
    created_at: ts, updated_at: ts, last_access: ts,
    size_bytes: sizeBytes, asset_count: uploads.length,
    thumb,
    views: 0, daily_views: {},
  };
  await putMeta(env, slug, meta);
  await setSavesIndexEntry(env, slug, meta);

  return json({ ok: true, slug, name, url: `/${slug}`, uploads }, 201);
}
