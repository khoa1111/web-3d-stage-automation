#!/usr/bin/env node
// Generate an ADMIN_PASSWORD_HASH value for Cloudflare secrets.
//
// Usage:  node scripts/hash-password.mjs 'your-password'
// Then:   wrangler secret put ADMIN_PASSWORD_HASH   (paste the output)
//   or for local dev, put it in .dev.vars as ADMIN_PASSWORD_HASH=<output>
//
// Output format matches functions/_lib/auth.js: pbkdf2$<iter>$<saltHex>$<hashHex>

import { pbkdf2Sync, randomBytes } from 'node:crypto';

const password = process.argv[2];
if (!password) {
  console.error("Usage: node scripts/hash-password.mjs 'your-password'");
  process.exit(1);
}

const iterations = 100000;
const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, iterations, 32, 'sha256');

console.log(`pbkdf2$${iterations}$${salt.toString('hex')}$${hash.toString('hex')}`);
