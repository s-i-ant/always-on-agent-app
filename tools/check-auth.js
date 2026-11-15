/**
 * Self-check for the access providers. Run after any change under lib/auth/:
 *
 *   node tools/check-auth.js
 *
 * Exercises the cases that could fail, not just the happy path: forged and
 * expired tokens, the wrong audience, an algorithm swap, lockout thresholds,
 * cross-site requests. Every case asserts both outcomes are reachable, so a
 * check that silently takes one branch for everything shows up as a failure.
 * Needs no network and writes only to a temporary directory.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aaa-check-'));
Object.assign(process.env, {
  AAA_WORKSPACE_DIR: tmp,
  AAA_AUTH_PROVIDER: 'cloudflare-access',
  AAA_ALLOWED_USER: 'owner@example.com',
  AAA_CF_TEAM_DOMAIN: 'team.cloudflareaccess.com',
  AAA_CF_AUD: 'aud-123',
});

const { verifyToken } = await import('../lib/auth/cloudflare-access.js');
const { hashPassword, verifyPassword, _test: pw } = await import('../lib/auth/password.js');
const { crossSiteRefusal, isLoopback } = await import('../lib/auth/index.js');

let failed = 0;
let passed = 0;
function check(name, actual, expected) {
  if (actual === expected) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL ${name}: expected ${expected}, got ${actual}`);
  }
}

/* ---------------- Cloudflare Access JWT ---------------- */

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const resolveKey = async (kid) => (kid === 'k1' ? publicKey : null);
const now = Math.floor(Date.now() / 1000);

function sign(claims, { kid = 'k1', alg = 'RS256', key = privateKey } = {}) {
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return `${h}.${p}.${sig}`;
}
const good = {
  aud: ['aud-123'], iss: 'https://team.cloudflareaccess.com', exp: now + 600, email: 'owner@example.com',
};
const ok = async (token) => Boolean(await verifyToken(token, { resolveKey }));

check('valid token accepted', await ok(sign(good)), true);
check('aud as a string accepted', await ok(sign({ ...good, aud: 'aud-123' })), true);
check('wrong audience rejected', await ok(sign({ ...good, aud: ['other'] })), false);
check('wrong issuer rejected', await ok(sign({ ...good, iss: 'https://evil.cloudflareaccess.com' })), false);
check('expired rejected', await ok(sign({ ...good, exp: now - 3600 })), false);
check('not-yet-valid rejected', await ok(sign({ ...good, nbf: now + 3600 })), false);
check('missing exp rejected', await ok(sign({ ...good, exp: undefined })), false);
check('signed by another key rejected', await ok(sign(good, { key: other.privateKey })), false);
check('unknown kid rejected', await ok(sign(good, { kid: 'k9' })), false);
check('alg none rejected', await ok(sign(good, { alg: 'none' })), false);
check('alg HS256 rejected', await ok(sign(good, { alg: 'HS256' })), false);
check('tampered payload rejected', await (async () => {
  const [h, , s] = sign(good).split('.');
  const p = Buffer.from(JSON.stringify({ ...good, email: 'attacker@example.com' })).toString('base64url');
  return ok(`${h}.${p}.${s}`);
})(), false);
check('garbage rejected', await ok('not.a.jwt'), false);
check('missing token rejected', await ok(undefined), false);

/* ---------------- password hashing ---------------- */

const stored = await hashPassword('correct horse battery');
check('right password verifies', await verifyPassword('correct horse battery', stored), true);
check('wrong password fails', await verifyPassword('correct horse batterx', stored), false);
check('empty stored hash fails', await verifyPassword('anything', ''), false);
check('short password refused', await hashPassword('short').then(() => true, () => false), false);
check('salted: same password, different hash', stored !== await hashPassword('correct horse battery'), true);

/* ---------------- throttle ---------------- */

const t0 = Date.now();
for (let i = 0; i < pw.PER_CLIENT - 1; i += 1) pw.recordFailure('10.0.0.1', t0);
check('below per-client limit: not locked', pw.lockedFor('10.0.0.1', t0) === 0, true);
pw.recordFailure('10.0.0.1', t0);
check('at per-client limit: locked', pw.lockedFor('10.0.0.1', t0) > 0, true);
check('other client unaffected', pw.lockedFor('10.0.0.2', t0), 0);
check('lock lifts after the window', pw.lockedFor('10.0.0.1', t0 + pw.WINDOW_MS + 1), 0);
for (let i = 0; i < pw.GLOBAL; i += 1) pw.recordFailure(`10.1.0.${i}`, t0);
check('global limit locks a fresh client', pw.lockedFor('10.9.9.9', t0) > 0, true);

/* ---------------- cookie parsing ---------------- */

check('cookie found among others', pw.cookieToken({ headers: { cookie: 'a=1; aaa_session=tok; b=2' } }), 'tok');
check('similar name not matched', pw.cookieToken({ headers: { cookie: 'xaaa_session=tok' } }), null);

/* ---------------- cross-site guard ---------------- */

const req = (method, origin, host, fwd) => ({
  method, headers: { origin, host, ...(fwd ? { 'x-forwarded-host': fwd } : {}) },
});
check('same-origin POST allowed', crossSiteRefusal(req('POST', 'https://app.example.com', 'app.example.com')), null);
check('cross-site POST refused', crossSiteRefusal(req('POST', 'https://evil.example', 'app.example.com')) !== null, true);
check('GET never refused', crossSiteRefusal(req('GET', 'https://evil.example', 'app.example.com')), null);
check('no Origin allowed', crossSiteRefusal(req('POST', undefined, 'app.example.com')), null);
check('proxy host honoured', crossSiteRefusal(req('POST', 'https://app.example.com', '127.0.0.1:3120', 'app.example.com')), null);
check('malformed Origin refused', crossSiteRefusal(req('POST', 'not a url', 'app.example.com')) !== null, true);

/* ---------------- loopback ---------------- */

check('127.0.0.1 is loopback', isLoopback('127.0.0.1'), true);
check('0.0.0.0 is not loopback', isLoopback('0.0.0.0'), false);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
