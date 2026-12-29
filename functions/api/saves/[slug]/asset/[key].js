import {respondAsset} from '../../../../_lib/asset.mjs';
// GET /api/saves/:slug/asset/:key   stream an asset from R2 (enabled saves only)

import { error, objectKey } from '../../../../_lib/util.js';
import { getMeta } from '../../../../_lib/meta.js';

export async function handleAsset(env, slug, key, request) {
  slug = String(slug).toLowerCase();
  key  = String(key);
  if (!/^[\w.-]+$/.test(key)) return error('Bad asset key', 400);

  const meta = await getMeta(env, slug);
  if (!meta || !meta.enabled) return error('Not found', 404);

  return respondAsset(request, env.BUCKET, objectKey(slug, key), true);
}
