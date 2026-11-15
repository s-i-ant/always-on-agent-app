/**
 * Cloudflare Access provider.
 *
 * Cloudflare puts a signed JWT in `Cf-Access-Jwt-Assertion` on every request
 * it lets through. The companion `Cf-Access-Authenticated-User-Email` header is
 * NOT trusted on its own: anything that reaches the port can set it. Identity
 * comes only from a token whose signature, issuer, audience and expiry check
 * out — per Cloudflare's "Validating JSON Web Tokens" documentation:
 *
 *  - RS256, signed by a key published at
 *    https://<team>.cloudflareaccess.com/cdn-cgi/access/certs
 *  - keys rotate (every six weeks, the old one valid for seven days after), so
 *    they are looked up by `kid` and never hard-coded
 *  - `aud` must contain this application's AUD tag; `iss` must be the team URL
 *
 * Node's built-in crypto does all of it; no JWT library.
 */

import crypto from 'node:crypto';

import { CF_TEAM_DOMAIN, CF_AUD } from '../../config.js';

export const name = 'cloudflare-access';
export const headerTrust = true;

const ISSUER = `https://${CF_TEAM_DOMAIN}`;
const CERTS_URL = `${ISSUER}/cdn-cgi/access/certs`;
const CLOCK_SKEW_S = 60;
// An unknown `kid` triggers a refetch, but not more often than this, so a
// stream of forged tokens can't turn the server into a request amplifier.
const REFETCH_MIN_MS = 60_000;
const FETCH_TIMEOUT_MS = 5000;

const keys = new Map();          // kid -> KeyObject
let lastFetch = 0;
let inflight = null;

async function refreshKeys() {
  if (inflight) return inflight;
  inflight = (async () => {
    lastFetch = Date.now();
    const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Cloudflare certs fetch failed: ${res.status}`);
    const body = await res.json();
    const next = new Map();
    for (const jwk of body.keys ?? []) {
      if (!jwk.kid || jwk.kty !== 'RSA') continue;
      try {
        next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
      } catch { /* skip a key we can't parse */ }
    }
    if (next.size) {
      keys.clear();
      for (const [k, v] of next) keys.set(k, v);
    }
  })().finally(() => { inflight = null; });
  return inflight;
}

async function keyFor(kid) {
  if (keys.has(kid)) return keys.get(kid);
  if (Date.now() - lastFetch < REFETCH_MIN_MS) return null;
  try {
    await refreshKeys();
  } catch (err) {
    console.error(`[aaa] ${err.message}`);
    return null;
  }
  return keys.get(kid) ?? null;
}

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Verify a Cloudflare Access token. Returns its claims, or null for anything
 * that fails any check. Exported for tools/check-auth.js.
 */
export async function verifyToken(token, { now = Date.now() / 1000, resolveKey = keyFor } = {}) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header;
  let claims;
  try {
    header = decodePart(parts[0]);
    claims = decodePart(parts[1]);
  } catch {
    return null;
  }
  // Pin the algorithm: never let the token choose how it is verified.
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;

  const key = await resolveKey(header.kid);
  if (!key) return null;

  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url'),
  );
  if (!valid) return null;

  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(CF_AUD)) return null;
  if (claims.iss !== ISSUER) return null;
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < now) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > now) return null;
  return claims;
}

export async function identify(req) {
  const claims = await verifyToken(req.headers['cf-access-jwt-assertion']);
  // Service tokens carry no email; this app is for one signed-in person.
  if (!claims || typeof claims.email !== 'string') return null;
  return { login: claims.email.trim().toLowerCase(), name: null };
}

export const missingIdentityMessage =
  'Not authorised: no valid Cloudflare Access token. Reach this app through its Cloudflare Access hostname.';
