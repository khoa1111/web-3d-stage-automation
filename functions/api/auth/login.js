import {
  verifyPassword, createToken, sessionCookie,
  DEFAULT_SHARE_USER, DEFAULT_SHARE_PASSWORD_HASH,
} from '../../_lib/auth.js';
import { json, error } from '../../_lib/util.js';

export async function handleLogin(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid request body');
  }
  const { user, password } = body || {};
  if (!user || !password) return error('Missing credentials');

  // Admin tier: full access, including the /admin dashboard.
  if (user === env.ADMIN_USER && await verifyPassword(password, env.ADMIN_PASSWORD_HASH)) {
    const token = await createToken(user, env.SESSION_SECRET, 'admin');
    return json({ ok: true, user, role: 'admin' }, 200, { 'set-cookie': sessionCookie(token) });
  }

  // Share tier: can publish shared links but cannot access the dashboard.
  const shareUser = env.SHARE_USER || DEFAULT_SHARE_USER;
  const shareHash = env.SHARE_PASSWORD_HASH || DEFAULT_SHARE_PASSWORD_HASH;
  if (user === shareUser && await verifyPassword(password, shareHash)) {
    const token = await createToken(user, env.SESSION_SECRET, 'share');
    return json({ ok: true, user, role: 'share' }, 200, { 'set-cookie': sessionCookie(token) });
  }

  return error('Invalid username or password', 401);
}
