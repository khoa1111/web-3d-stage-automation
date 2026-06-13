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

export default {
  async fetch(request, env, ctx) {
    const url  = new URL(request.url);
    const path = url.pathname;
    const m    = request.method;

    // Admin auth gate. Sharing (publishing a project) no longer requires an
    // admin login, so POST /api/saves, the availability probe, and PATCH (the
    // enable-after-upload step) are public. The admin dashboard (listing every
    // save) and stats stay protected. DELETE is allowed for anyone only on a
    // still-disabled save (an upload rollback); deleting a live project needs
    // an admin session. We only resolve the session for the routes that care,
    // to avoid the cost on every static-asset request.
    const isStatsGet = path === '/api/stats';
    const isSavesGet = path === '/api/saves' && m === 'GET';
    let delHit;
    const isSaveDelete = !!(delHit = path.match(/^\/api\/saves\/([^/]+)$/)) && m === 'DELETE';
    if (isStatsGet || isSavesGet || isSaveDelete) {
      const isAdmin = !!(await getSession(request, env));
      if (!isAdmin) {
        if (isStatsGet || isSavesGet) return error('Unauthorized', 401);
        if (isSaveDelete) {
          const meta = await getMeta(env, delHit[1]);
          if (meta && meta.enabled) return error('Unauthorized', 401);
        }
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
    return env.ASSETS.fetch(request);
  },

  // Cron entry point: remove projects that have been inactive past the
  // retention window (3 months) along with their stored data. Configure the
  // schedule in wrangler.jsonc ([triggers].crons).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeExpired(env).catch(() => {}));
  },
};
