import { getSession } from '../../_lib/auth.js';
import { json } from '../../_lib/util.js';

export async function handleMe(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ authenticated: false }, 200);
  return json({ authenticated: true, user: session.u }, 200);
}
