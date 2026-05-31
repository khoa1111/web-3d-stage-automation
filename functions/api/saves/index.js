// GET  /api/saves        list all saves (admin) with view counts
// POST /api/saves        create a save from multipart form (admin)

import { json, error, isValidSlug, nowIso, objectKey } from '../../_lib/util.js';

export async function onRequestGet({ env }) {
  const { results } = await env.DB.prepare(
    `SELECT s.slug, s.name, s.enabled, s.created_at, s.updated_at,
            s.size_bytes, s.asset_count,
            (SELECT COUNT(*) FROM usage_events u WHERE u.slug = s.slug) AS views
       FROM saves s
      ORDER BY s.updated_at DESC`,
  ).all();
  return json({ saves: results || [] });
}

export async function onRequestPost({ request, env }) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return error('Expected multipart form data');
  }

  const slug = String(form.get('slug') || '').trim().toLowerCase();
  const name = String(form.get('name') || '').trim();
  const fsp = form.get('fsp');

  if (!isValidSlug(slug)) return error('Invalid slug (use a-z, 0-9, hyphens; not a reserved word)');
  if (!name) return error('Name is required');
  if (!(fsp instanceof File) && typeof fsp !== 'string') return error('Missing project (.fsp) data');

  const existing = await env.DB.prepare('SELECT slug FROM saves WHERE slug = ?').bind(slug).first();
  if (existing) return error('That slug is already taken', 409);

  // Validate the .fsp is parseable JSON with LEDs before storing anything.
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

  // Store the lean .fsp.
  await env.BUCKET.put(objectKey(slug, 'project.fsp'), fspText, {
    httpMetadata: { contentType: 'application/json' },
  });

  // Store every asset:* file. Field name (after the prefix) becomes the R2 sub-key.
  for (const [field, value] of form.entries()) {
    if (!field.startsWith('asset:') || !(value instanceof File)) continue;
    const sub = field.slice('asset:'.length);
    if (!/^[\w.-]+$/.test(sub)) continue; // keep keys filesystem-safe
    const buf = await value.arrayBuffer();
    await env.BUCKET.put(objectKey(slug, sub), buf, {
      httpMetadata: { contentType: value.type || 'application/octet-stream' },
      customMetadata: { name: value.name || sub },
    });
    sizeBytes += buf.byteLength;
    assetCount += 1;
  }

  const ts = nowIso();
  await env.DB.prepare(
    `INSERT INTO saves (slug, name, enabled, created_at, updated_at, size_bytes, asset_count)
     VALUES (?, ?, 1, ?, ?, ?, ?)`,
  ).bind(slug, name, ts, ts, sizeBytes, assetCount).run();

  return json({ ok: true, slug, name, url: `/${slug}` }, 201);
}
