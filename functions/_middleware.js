// Gates admin-only API routes. Public routes pass through untouched.
//
// Admin (require a valid session):
//   GET    /api/saves            (list)
//   POST   /api/saves            (create)
//   PATCH  /api/saves/:slug
//   DELETE /api/saves/:slug
//   GET    /api/stats
// Public (no auth):
//   GET    /api/saves/:slug
//   GET    /api/saves/:slug/asset/:key
//   POST   /api/auth/login, POST /api/auth/logout

import { getSession } from './_lib/auth.js';
import { error } from './_lib/util.js';

function isAdminRoute(method, path) {
  if (path === '/api/stats') return true;
  if (path === '/api/saves') return method === 'GET' || method === 'POST';
  // /api/saves/:slug  → PATCH/DELETE are admin; GET is public.
  if (/^\/api\/saves\/[^/]+$/.test(path)) return method === 'PATCH' || method === 'DELETE';
  return false;
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);

  if (isAdminRoute(request.method, url.pathname)) {
    const session = await getSession(request, env);
    if (!session) return error('Unauthorized', 401);
    context.data.session = session;
  }

  return next();
}
