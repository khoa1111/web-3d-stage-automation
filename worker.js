// Cloudflare Workers entry point.
//
// Routes API requests to their handlers and falls back to static asset
// serving (via env.ASSETS) for everything else. Also handles /<slug> routing
// so a published project URL opens the editor with the project pre-loaded.
//
// Secrets required (set via `wrangler secret put`):
//   ADMIN_USER           plain admin username
//   ADMIN_PASSWORD_HASH  pbkdf2$<iter>$<salt>$<hash>  (see scripts/hash-password.mjs)
//   SESSION_SECRET       random string for HMAC session tokens

import { handleLogin }  from './functions/api/auth/login.js';
import { handleLogout } from './functions/api/auth/logout.js';
import { handleMe }     from './functions/api/auth/me.js';
import { handleSavesList, handleSavesCreate, handleSavesCheck } from './functions/api/saves/index.js';
import { handleSaveGet, handleSavePatch, handleSaveDelete } from './functions/api/saves/[slug].js';
import { handleAsset }  from './functions/api/saves/[slug]/asset/[key].js';
import { handleStats }  from './functions/api/stats.js';
import { getSession }   from './functions/_lib/auth.js';
import { error, isValidSlug } from './functions/_lib/util.js';
import { getMeta, purgeExpired } from './functions/_lib/meta.js';

// Serve a static asset, adding cache headers. Long-lived immutable media
// (fonts, images, icons, models under /assets) caches for a week; app code
// (/src, /styles) is served with revalidation so a deploy is picked up promptly
// (the ASSETS binding already sends ETags, so repeat visits get cheap 304s).
async function serveStatic(request, env) {
  const res = await env.ASSETS.fetch(request);
  if (!res.ok || request.method !== 'GET') return res;
  const p = new URL(request.url).pathname;
  let cc = null;
  if (/^\/assets\//.test(p) || /\.(woff2?|ttf|otf|png|jpe?g|gif|svg|webp|ico|glb|gltf)$/i.test(p)) {
    cc = 'public, max-age=604800';                 // 7 days, static media
  } else if (/\.(js|mjs|css)$/i.test(p)) {
    cc = 'public, max-age=0, must-revalidate';     // app code: revalidate via ETag
  }
  if (!cc) return res;
  const headers = new Headers(res.headers);
  headers.set('cache-control', cc);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url  = new URL(request.url);
    const path = url.pathname;
    const m    = request.method;

    // Auth gate. Two tiers: 'admin' (full access incl. the dashboard) and
    // 'share' (publish-only — used by the Share button login). Publishing a
    // project (POST /api/saves, PATCH to enable) needs any valid session; the
    // admin dashboard (listing every save) and stats need an admin session.
    // The availability probe stays public so the Share dialog's live name/slug
    // hints work before the user signs in. DELETE: admin may delete anything,
    // a share user only a still-disabled save (an upload rollback). The session
    // is only resolved for these routes to avoid cost on static-asset requests.
    const isStatsGet  = path === '/api/stats';
    const isSavesGet  = path === '/api/saves' && m === 'GET';
    const isSavesPost = path === '/api/saves' && m === 'POST';
    let oneHit = path.match(/^\/api\/saves\/([^/]+)$/);
    const isSavePatch  = !!oneHit && m === 'PATCH';
    const isSaveDelete = !!oneHit && m === 'DELETE';
    if (isStatsGet || isSavesGet || isSavesPost || isSavePatch || isSaveDelete) {
      const session = await getSession(request, env);
      const isAuthed = !!session;
      const isAdmin  = session?.r === 'admin';
      if ((isStatsGet || isSavesGet) && !isAdmin) return error('Unauthorized', 401);
      if ((isSavesPost || isSavePatch) && !isAuthed) return error('Unauthorized', 401);
      if (isSaveDelete && !isAdmin) {
        if (!isAuthed) return error('Unauthorized', 401);
        const meta = await getMeta(env, oneHit[1]);
        if (meta && meta.enabled) return error('Unauthorized', 401);
      }
    }

    // ---- Auth ----
    if (path === '/api/auth/login'  && m === 'POST') return handleLogin(request, env);
    if (path === '/api/auth/logout' && m === 'POST') return handleLogout();
    if (path === '/api/auth/me'     && m === 'GET')  return handleMe(request, env);

    // ---- Stats ----
    if (path === '/api/stats' && m === 'GET') return handleStats(env);

    // ---- Saves collection ----
    if (path === '/api/saves/check' && m === 'GET') return handleSavesCheck(request, env);
    if (path === '/api/saves' && m === 'GET')  return handleSavesList(env, ctx);
    if (path === '/api/saves' && m === 'POST') return handleSavesCreate(request, env);

    // ---- Single save ----
    let hit;
    if ((hit = path.match(/^\/api\/saves\/([^/]+)$/))) {
      const slug = hit[1];
      if (m === 'GET')    return handleSaveGet(request, env, slug, ctx);
      if (m === 'PATCH')  return handleSavePatch(request, env, slug);
      if (m === 'DELETE') return handleSaveDelete(env, slug);
    }

    // ---- Asset streaming ----
    if ((hit = path.match(/^\/api\/saves\/([^/]+)\/asset\/([^/]+)$/))) {
      return handleAsset(env, hit[1], hit[2]);
    }

    // ---- Slug page routing ----
    // A single-segment path like /saved-01 → serve the editor shell.
    if ((hit = path.match(/^\/([^/]+)$/)) && m === 'GET') {
      const slug = hit[1].toLowerCase();
      if (isValidSlug(slug)) {
        const meta = await getMeta(env, slug);
        const shell = await env.ASSETS.fetch(
          new Request(new URL('/', request.url), request),
        );
        if (meta && meta.enabled) return shell;
        return new Response(shell.body, { status: 404, headers: shell.headers });
      }
    }

    // ---- Static assets (catch-all) ----
    return serveStatic(request, env);
  },

  // Cron entry point: remove projects that have been inactive past the
  // retention window (3 months) along with their stored data. Configure the
  // schedule in wrangler.jsonc ([triggers].crons).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeExpired(env).catch(() => {}));
  },
};
