// GET  /api/saves        list all saves (admin) with view counts
// POST /api/saves        create a save (admin); writes the lean .fsp + meta and
//                        returns presigned R2 PUT URLs so the browser uploads
//                        large assets directly to R2 (bypassing the Worker).

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';
import { getMeta, putMeta, listAllMeta } from '../../_lib/meta.js';
import { presignPut, canPresign } from '../../_lib/r2presign.js';

export async function handleSavesList(env) {
  const metas = await listAllMeta(env);
  const saves = metas.map(m => ({
    slug:        m.slug,
    name:        m.name,
    enabled:     m.enabled,
    created_at:  m.created_at,
    updated_at:  m.updated_at,
    size_bytes:  m.size_bytes,
    asset_count: m.asset_count,
    views:       m.views || 0,
  }));
  return json({ saves });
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

  if (!isValidSlug(slug)) return error('Invalid slug (use a-z, 0-9, hyphens; not a reserved word)');
  if (!name) return error('Name is required');
  if (!snap || !Array.isArray(snap.leds)) return error('Project file has no LED data');

  const existing = await getMeta(env, slug);
  if (existing) return error('That slug is already taken', 409);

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
    created_at: ts, updated_at: ts,
    size_bytes: sizeBytes, asset_count: uploads.length,
    views: 0, daily_views: {},
  });

  return json({ ok: true, slug, name, url: `/${slug}`, uploads }, 201);
}
