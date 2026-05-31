// GET /api/saves/:slug/asset/:key   stream an asset from R2 (enabled saves only)

import { error, objectKey } from '../../../../_lib/util.js';

export async function handleAsset(env, slug, key) {
  slug = String(slug).toLowerCase();
  key  = String(key);
  if (!/^[\w.-]+$/.test(key)) return error('Bad asset key', 400);

  const row = await env.DB.prepare('SELECT enabled FROM saves WHERE slug = ?').bind(slug).first();
  if (!row || !row.enabled) return error('Not found', 404);

  const obj = await env.BUCKET.get(objectKey(slug, key));
  if (!obj) return error('Not found', 404);

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  return new Response(obj.body, { headers });
}
