// Authentication helpers: PBKDF2 password verification + HMAC session tokens.
//
// Secrets (set via `wrangler secret put`):
//   ADMIN_USER           plain admin username
//   ADMIN_PASSWORD_HASH  format: pbkdf2$<iterations>$<saltHex>$<hashHex>
//                        (generate with scripts/hash-password.mjs)
//   SESSION_SECRET       random string used to sign session tokens

const enc = new TextEncoder();
const SESSION_COOKIE = 'fs_admin';
const SESSION_TTL_SEC = 60 * 60 * 8; // 8 hours

// Default "share" tier credentials (can publish shared links but cannot access
// the /admin dashboard). Overridable via the SHARE_USER / SHARE_PASSWORD_HASH
// env vars. This is a deliberately low-trust, shared credential.
export const DEFAULT_SHARE_USER = 'felic';
export const DEFAULT_SHARE_PASSWORD_HASH =
  'pbkdf2$100000$162294eb973332cf4ea49698cb89092f$5222bd7fce1f0a6bf4cc114e2db56a21e3a49d026134091087897238ca85a36e';

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(str) {
  const out = new Uint8Array(str.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(str.substr(i * 2, 2), 16);
  return out;
}

function b64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Constant-time string comparison.
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    key, 256,
  );
  return hex(bits);
}

// Verify a password against the stored "pbkdf2$iter$salt$hash" string.
export async function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1], 10);
  const saltBytes = fromHex(parts[2]);
  const want = parts[3];
  const got = await pbkdf2(password, saltBytes, iterations);
  return timingSafeEqual(got, want);
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64urlEncode(new Uint8Array(sig));
}

// Issue a signed session token for the given user. `role` is 'admin' (full
// access incl. the dashboard) or 'share' (publish-only).
export async function createToken(user, secret, role = 'admin') {
  const payload = { u: user, r: role, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC };
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await hmac(secret, body);
  return `${body}.${sig}`;
}

export async function verifyToken(token, secret) {
  if (!token || !secret) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = await hmac(secret, body);
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function readCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// Returns the session payload if the request carries a valid admin token.
export async function getSession(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  return verifyToken(token, env.SESSION_SECRET);
}

export function sessionCookie(token) {
  const attrs = `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SEC}`;
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${attrs}`;
}

export function clearCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
