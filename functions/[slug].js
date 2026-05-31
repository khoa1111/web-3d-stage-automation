// Serves the editor (index.html) for a save slug like /saved-01. main.js reads
// location.pathname and loads the project via the API. Reserved/invalid slugs
// fall through to normal static handling; unknown/disabled saves return 404 but
// still carry the editor shell so the client can show a "not found" message.

import { isValidSlug } from './_lib/util.js';

export async function onRequest(context) {
  const { params, env, next, request } = context;
  const slug = String(params.slug || '').toLowerCase();

  // Reserved words and bad slugs are never saves — let static handling run.
  if (!isValidSlug(slug)) return next();

  const row = await env.DB.prepare('SELECT enabled FROM saves WHERE slug = ?').bind(slug).first();

  // Serve the SPA shell from "/" (fetching /index.html would 308-redirect to /,
  // which would drop the slug from the URL).
  const shell = await env.ASSETS.fetch(new Request(new URL('/', request.url), request));

  if (row && row.enabled) return shell;
  return new Response(shell.body, { status: 404, headers: shell.headers });
}
