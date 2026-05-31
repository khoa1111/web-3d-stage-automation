// GET  /api/saves        list all saves (admin) with view counts
// POST /api/saves        create a save from multipart form (admin)

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';
import { getMeta, putMeta, listAllMeta } from '../../_lib/meta.js';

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
  let form;
  try {
    form = await request.formData();
  } catch {
    return error('Expected multipart form data');
  }

  const slug = String(form.get('slug') || '').trim().toLowerCase();
  const name = String(form.get('name') || '').trim();
  const fsp  = form.get('fsp');

  if (!isValidSlug(slug)) return error('Invalid slug (use a-z, 0-9, hyphens; not a reserved word)');
  if (!name) return error('Name is required');
  if (!(fsp instanceof File) && typeof fsp !== 'string') return error('Missing project (.fsp) data');

  const existing = await getMeta(env, slug);
  if (existing) return error('That slug is already taken', 409);

  const fspText = fsp instanceof File ? await fsp.text() : fsp;
  let snap;
  try {
    snap = JSON.parse(fspText);
  } catch {
    return error('Project file is not valid JSON');
  }
  if (!snap || !Array.isArray(snap.leds)) return error('Project file has no LED data');

  let sizeBytes = new TextEncoder().encode(fspText).length;
  let assetCount = 0;

  await env.BUCKET.put(objectKey(slug, 'project.fsp'), fspText, {
    httpMetadata: { contentType: 'application/json' },
  });

  for (const [field, value] of form.entries()) {
    if (!field.startsWith('asset:') || !(value instanceof File)) continue;
    const sub = field.slice('asset:'.length);
    if (!/^[\w.-]+$/.test(sub)) continue;
    const buf = await value.arrayBuffer();
    await env.BUCKET.put(objectKey(slug, sub), buf, {
      httpMetadata: { contentType: value.type || 'application/octet-stream' },
      customMetadata: { name: value.name || sub },
    });
    sizeBytes += buf.byteLength;
    assetCount += 1;
  }

  const ts = nowIso();
  await putMeta(env, slug, {
    slug, name, enabled: 1,
    created_at: ts, updated_at: ts,
    size_bytes: sizeBytes, asset_count: assetCount,
    views: 0, daily_views: {},
  });

  return json({ ok: true, slug, name, url: `/${slug}` }, 201);
}
