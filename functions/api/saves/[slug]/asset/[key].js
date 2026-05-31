// GET /api/saves/:slug/asset/:key   stream an asset from R2 (enabled saves only)

import { error, objectKey } from '../../../../_lib/util.js';
import { getMeta } from '../../../../_lib/meta.js';

export async function handleAsset(env, slug, key) {
  slug = String(slug).toLowerCase();
  key  = String(key);
  if (!/^[\w.-]+$/.test(key)) return error('Bad asset key', 400);

  const meta = await getMeta(env, slug);
  if (!meta || !meta.enabled) return error('Not found', 404);

  const obj = await env.BUCKET.get(objectKey(slug, key));
  if (!obj) return error('Not found', 404);

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  return new Response(obj.body, { headers });
}
