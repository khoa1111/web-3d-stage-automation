import { clearCookie } from '../../_lib/auth.js';
import { json } from '../../_lib/util.js';

export function handleLogout() {
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
}
