import { getSession } from '../../_lib/auth.js';
import { json } from '../../_lib/util.js';

export async function handleMe(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ authenticated: false }, 200);
  // role is 'admin' (dashboard access) or 'share' (publish-only).
  return json({ authenticated: true, user: session.u, role: session.r || 'admin' }, 200);
}
