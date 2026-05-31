import { getSession } from '../../_lib/auth.js';
import { json } from '../../_lib/util.js';

// Lets the admin SPA check whether the current cookie is still valid.
export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session) return json({ authenticated: false }, 200);
  return json({ authenticated: true, user: session.u }, 200);
}
