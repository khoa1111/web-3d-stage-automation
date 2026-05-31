import { verifyPassword, createToken, sessionCookie } from '../../_lib/auth.js';
import { json, error } from '../../_lib/util.js';

export async function onRequestPost({ request, env }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid request body');
  }
  const { user, password } = body || {};
  if (!user || !password) return error('Missing credentials');

  const userOk = user === env.ADMIN_USER;
  const passOk = await verifyPassword(password, env.ADMIN_PASSWORD_HASH);
  // Always run both checks before responding to avoid leaking which failed.
  if (!userOk || !passOk) return error('Invalid username or password', 401);

  const token = await createToken(user, env.SESSION_SECRET);
  return json({ ok: true, user }, 200, { 'set-cookie': sessionCookie(token) });
}
