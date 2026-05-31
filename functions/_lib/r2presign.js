// Generate an S3 SigV4 presigned PUT URL for a Cloudflare R2 object so the
// browser can upload large assets directly to R2, bypassing the Worker (which
// caps request bodies at ~100MB and has a 128MB memory limit).
//
// Requires these env vars / secrets:
//   R2_ACCOUNT_ID         e.g. 3ac9c954...  (the <id> in <id>.r2.cloudflarestorage.com)
//   R2_ACCESS_KEY_ID      R2 S3 API access key id
//   R2_SECRET_ACCESS_KEY  R2 S3 API secret
//   R2_BUCKET_NAME        bucket name (defaults to "web-3d-stage-automation")

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(str) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(str)));
}

async function hmac(key, str) {
  const k = await crypto.subtle.importKey(
    'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(str)));
}

// Has the worker been given the R2 S3 credentials it needs to presign?
export function canPresign(env) {
  return !!(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY);
}

export async function presignPut(env, key, { expires = 3600 } = {}) {
  const account   = env.R2_ACCOUNT_ID;
  const bucket    = env.R2_BUCKET_NAME || 'web-3d-stage-automation';
  const accessKey = env.R2_ACCESS_KEY_ID;
  const secret    = env.R2_SECRET_ACCESS_KEY;
  const host      = `${account}.r2.cloudflarestorage.com`;
  const region    = 'auto';
  const service   = 's3';

  const now      = new Date();
  const amzDate   = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const scope     = `${dateStamp}/${region}/${service}/aws4_request`;

  // Path-style key; encode each segment but keep the slashes.
  const canonicalUri = `/${bucket}/` + key.split('/').map(encodeURIComponent).join('/');

  const query = {
    'X-Amz-Algorithm':     'AWS4-HMAC-SHA256',
    'X-Amz-Credential':    `${accessKey}/${scope}`,
    'X-Amz-Date':          amzDate,
    'X-Amz-Expires':       String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(query).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
    .join('&');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate    = await hmac(enc.encode('AWS4' + secret), dateStamp);
  const kRegion  = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  const kSigning = await hmac(kService, 'aws4_request');
  const signature = hex(await hmac(kSigning, stringToSign));

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
