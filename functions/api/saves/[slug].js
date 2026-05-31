// GET    /api/saves/:slug   public: returns the project + asset URLs (enabled only)
// PATCH  /api/saves/:slug   admin: rename / enable / change slug
// DELETE /api/saves/:slug   admin: remove R2 objects + D1 row

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';

// Attach a fetchable `url` to every asset entry in the manifest.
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

export async function onRequestGet({ params, env, request, waitUntil }) {
  const slug = String(params.slug || '').toLowerCase();
  const row = await env.DB.prepare(
    'SELECT slug, name, enabled FROM saves WHERE slug = ?',
  ).bind(slug).first();
  if (!row || !row.enabled) return error('Not found', 404);

  const obj = await env.BUCKET.get(objectKey(slug, 'project.fsp'));
  if (!obj) return error('Project data missing', 404);

  let snap;
  try {
    snap = JSON.parse(await obj.text());
  } catch {
    return error('Project data corrupt', 500);
  }

  // Record the view without blocking the response.
  const ua = request.headers.get('user-agent') || '';
  waitUntil(env.DB.prepare(
    'INSERT INTO usage_events (slug, ts, ua) VALUES (?, ?, ?)',
  ).bind(slug, nowIso(), ua.slice(0, 255)).run());

  return json({ slug, name: row.name, project: withAssetUrls(snap, slug) });
}

export async function onRequestPatch({ params, env, request }) {
  const slug = String(params.slug || '').toLowerCase();
  const row = await env.DB.prepare('SELECT slug FROM saves WHERE slug = ?').bind(slug).first();
  if (!row) return error('Not found', 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid request body');
  }

  const ts = nowIso();
  let targetSlug = slug;

  // Optional slug rename: copy every R2 object to the new prefix, then delete old.
  if (body.slug != null && body.slug !== slug) {
    const newSlug = String(body.slug).trim().toLowerCase();
    if (!isValidSlug(newSlug)) return error('Invalid new slug');
    const clash = await env.DB.prepare('SELECT slug FROM saves WHERE slug = ?').bind(newSlug).first();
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
    await env.DB.prepare('UPDATE usage_events SET slug = ? WHERE slug = ?').bind(newSlug, slug).run();
    targetSlug = newSlug;
  }

  const name = body.name != null ? String(body.name).trim() : null;
  const enabled = body.enabled != null ? (body.enabled ? 1 : 0) : null;

  await env.DB.prepare(
    `UPDATE saves
        SET slug = ?,
            name = COALESCE(?, name),
            enabled = COALESCE(?, enabled),
            updated_at = ?
      WHERE slug = ?`,
  ).bind(targetSlug, name, enabled, ts, slug).run();

  return json({ ok: true, slug: targetSlug });
}

export async function onRequestDelete({ params, env }) {
  const slug = String(params.slug || '').toLowerCase();
  const row = await env.DB.prepare('SELECT slug FROM saves WHERE slug = ?').bind(slug).first();
  if (!row) return error('Not found', 404);

  // Delete all stored files for this save.
  const listed = await env.BUCKET.list({ prefix: `saves/${slug}/` });
  for (const o of listed.objects) await env.BUCKET.delete(o.key);

  await env.DB.prepare('DELETE FROM usage_events WHERE slug = ?').bind(slug).run();
  await env.DB.prepare('DELETE FROM saves WHERE slug = ?').bind(slug).run();

  return json({ ok: true });
}
