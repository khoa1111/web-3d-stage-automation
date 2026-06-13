// GET    /api/saves/:slug   public: returns the project + asset URLs (enabled only)
// PATCH  /api/saves/:slug   admin: rename / enable / change slug
// DELETE /api/saves/:slug   admin: remove R2 objects + meta

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';
import {
  getMeta, putMeta, trackView, deleteSaveData,
  setSavesIndexEntry, removeSavesIndexEntry,
} from '../../_lib/meta.js';

function withAssetUrls(snap, slug) {
  const a = snap.assets;
  if (!a) return snap;
  if (a.model?.key) a.model.url = `/api/saves/${slug}/asset/${a.model.key}`;
  if (a.media) {
    for (const g of Object.keys(a.media)) {
      if (a.media[g]?.key) a.media[g].url = `/api/saves/${slug}/asset/${a.media[g].key}`;
    }
  }
  return snap;
}

export async function handleSaveGet(request, env, slug, ctx) {
  slug = String(slug).toLowerCase();
  const meta = await getMeta(env, slug);
  if (!meta || !meta.enabled) return error('Not found', 404);

  const obj = await env.BUCKET.get(objectKey(slug, 'project.fsp'));
  if (!obj) return error('Project data missing', 404);

  let snap;
  try {
    snap = JSON.parse(await obj.text());
  } catch {
    return error('Project data corrupt', 500);
  }

  const ua = request.headers.get('user-agent') || '';
  ctx.waitUntil(trackView(env, slug));

  return json({ slug, name: meta.name, project: withAssetUrls(snap, slug) });
}

export async function handleSavePatch(request, env, slug) {
  slug = String(slug).toLowerCase();
  const meta = await getMeta(env, slug);
  if (!meta) return error('Not found', 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid request body');
  }

  const ts = nowIso();
  let targetSlug = slug;

  if (body.slug != null && body.slug !== slug) {
    const newSlug = String(body.slug).trim().toLowerCase();
    if (!isValidSlug(newSlug)) return error('Invalid new slug');
    const clash = await getMeta(env, newSlug);
    if (clash) return error('That slug is already taken', 409);

    const listed = await env.BUCKET.list({ prefix: `saves/${slug}/` });
    for (const o of listed.objects) {
      const sub = o.key.slice(`saves/${slug}/`.length);
      const src = await env.BUCKET.get(o.key);
      if (src) {
        await env.BUCKET.put(objectKey(newSlug, sub), await src.arrayBuffer(), {
          httpMetadata: src.httpMetadata,
          customMetadata: src.customMetadata,
        });
      }
      await env.BUCKET.delete(o.key);
    }
    targetSlug = newSlug;
  }

  const name    = body.name    != null ? String(body.name).trim() : null;
  const enabled = body.enabled != null ? (body.enabled ? 1 : 0)  : null;

  const updated = {
    ...meta,
    slug:       targetSlug,
    name:       name    != null ? name    : meta.name,
    enabled:    enabled != null ? enabled : meta.enabled,
    updated_at: ts,
  };
  await putMeta(env, targetSlug, updated);

  // Keep the aggregate index in sync (handles enable/disable, rename, re-slug).
  if (targetSlug !== slug) await removeSavesIndexEntry(env, slug);
  await setSavesIndexEntry(env, targetSlug, updated);

  return json({ ok: true, slug: targetSlug });
}

export async function handleSaveDelete(env, slug) {
  slug = String(slug).toLowerCase();
  const meta = await getMeta(env, slug);
  if (!meta) return error('Not found', 404);

  await deleteSaveData(env, slug);

  return json({ ok: true });
}
