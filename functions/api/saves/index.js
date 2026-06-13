// GET  /api/saves        list all saves (admin) with view counts + lifecycle
// GET  /api/saves/check  check slug/name availability (admin, for the Share UI)
// POST /api/saves        create a save (admin); writes the lean .fsp + meta and
//                        returns presigned R2 PUT URLs so the browser uploads
//                        large assets directly to R2 (bypassing the Worker).

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';
import { getMeta, putMeta, listAllMeta, purgeExpired, deletionDate } from '../../_lib/meta.js';
import { presignPut, canPresign } from '../../_lib/r2presign.js';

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

  let slugTaken = false;
  if (slug && slug !== ignore) slugTaken = !!(await getMeta(env, slug));

  let nameTaken = false;
  if (name) {
    const metas = await listAllMeta(env);
    nameTaken = metas.some(m => (m.name || '').trim().toLowerCase() === name && m.slug !== ignore);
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
  const metas = await listAllMeta(env);
  if (metas.some(m => (m.name || '').trim().toLowerCase() === name.toLowerCase())) {
    return error('That project name is already taken', 409);
  }

  const fspText = JSON.stringify(snap);
  let sizeBytes = new TextEncoder().encode(fspText).length;

  // The .fsp is small JSON, so it goes straight through the Worker.
  await env.BUCKET.put(objectKey(slug, 'project.fsp'), fspText, {
    httpMetadata: { contentType: 'application/json' },
  });

  // Each declared asset gets a presigned PUT URL; the browser uploads to R2.
  const uploads = [];
  for (const a of assets) {
    const key = String(a?.key || '');
    if (!/^[\w.-]+$/.test(key)) continue;
    sizeBytes += Math.max(0, Number(a.size) || 0);
    uploads.push({ key, url: await presignPut(env, objectKey(slug, key), { expires: 3600 }) });
  }

  // Created disabled; the client enables it once every asset upload succeeds.
  const ts = nowIso();
  await putMeta(env, slug, {
    slug, name, enabled: 0,
    created_at: ts, updated_at: ts, last_access: ts,
    size_bytes: sizeBytes, asset_count: uploads.length,
    thumb,
    views: 0, daily_views: {},
  });

  return json({ ok: true, slug, name, url: `/${slug}`, uploads }, 201);
}
