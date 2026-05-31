// Shared helpers for the Worker API handlers.

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function error(message, status = 400) {
  return json({ error: message }, status);
}

// Slugs become public URLs (/saved-01) and R2 prefixes, so keep them tight.
const RESERVED = new Set(['admin', 'api', 'index', 'assets', 'src', 'styles', 'favicon', 'cname']);

export function isValidSlug(slug) {
  return typeof slug === 'string'
    && /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)
    && !RESERVED.has(slug);
}

export function nowIso() {
  return new Date().toISOString();
}

// R2 object key for a save's file (the lean .fsp or an asset).
export function objectKey(slug, sub) {
  return `saves/${slug}/${sub}`;
}
