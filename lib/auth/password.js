/**
 * Password provider: the app's own sign-in, for deployments with no identity
 * proxy in front (a LAN, or a port open to the internet).
 *
 * Whoever signs in here gets a shell as the server's user, so every choice
 * below leans towards refusing:
 *
 *  - The password is stored only as an scrypt hash (OWASP's recommended
 *    parameters: N=2^17, r=8, p=1), compared in constant time.
 *  - A session is 32 random bytes in an HttpOnly, Secure, SameSite=Strict
 *    cookie. The server stores only its SHA-256, so a leaked data/ directory
 *    does not hand over live sessions.
 *  - Sessions expire after AAA_SESSION_TTL_DAYS without use, and all of them
 *    are revoked whenever the password is changed.
 *  - Failed sign-ins lock out per client address and, above a global ceiling,
 *    for everyone — see `throttle` below.
 *
 * Start-up (lib/auth/index.js) refuses a non-loopback bind without TLS, so a
 * password never crosses a network in the clear.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { DATA_DIR, SESSION_TTL_DAYS, BEHIND_TLS_PROXY } from '../../config.js';
import { sendJson, sendError, readJsonBody } from '../http.js';

export const name = 'password';
export const headerTrust = false;

export const PASSWORD_FILE = path.join(DATA_DIR, 'auth.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'auth-sessions.json');
const COOKIE = 'aaa_session';
const MIN_PASSWORD_LENGTH = 12;

const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const KEY_LEN = 64;

const TTL_MS = Math.max(1, SESSION_TTL_DAYS) * 24 * 60 * 60 * 1000;
// Last-seen is refreshed in memory on every request but written to disk at
// most this often; losing up to an hour of "last seen" on a crash is harmless.
const PERSIST_EVERY_MS = 60 * 60 * 1000;

/* ---------------- hashing ---------------- */

function scrypt(password, salt, params = SCRYPT) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LEN, params, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  const { N, r, p } = SCRYPT;
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, N, r, p, salt, hash] = String(stored ?? '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash || typeof password !== 'string') return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'),
    { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function passwordIsSet() {
  return existsSync(PASSWORD_FILE);
}

async function storedHash() {
  try {
    return JSON.parse(await fs.readFile(PASSWORD_FILE, 'utf8')).password ?? null;
  } catch {
    return null;
  }
}

/** Used by tools/set-password.js. Revokes every session. */
export async function setPassword(password) {
  const hash = await hashPassword(password);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(PASSWORD_FILE, JSON.stringify({ password: hash }, null, 2), { mode: 0o600 });
  await fs.rm(SESSIONS_FILE, { force: true });
}

/* ---------------- sessions ---------------- */

let sessions = null;     // sha256(token) hex -> { created, seen, persisted }

async function loadSessions() {
  if (sessions) return sessions;
  try {
    sessions = new Map(Object.entries(JSON.parse(await fs.readFile(SESSIONS_FILE, 'utf8'))));
  } catch {
    sessions = new Map();
  }
  return sessions;
}

async function saveSessions() {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.seen > TTL_MS) sessions.delete(k);
  const out = {};
  for (const [k, s] of sessions) {
    s.persisted = now;
    out[k] = { created: s.created, seen: s.seen };
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SESSIONS_FILE, JSON.stringify(out, null, 2), { mode: 0o600 });
}

const digest = (token) => crypto.createHash('sha256').update(token).digest('hex');

function cookieToken(req) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === COOKIE) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

function sessionCookie(token, maxAgeSeconds) {
  // Max-Age is long on purpose: expiry is enforced server-side (sliding), and
  // a cookie that outlived its session is simply rejected.
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

/*
 * `npm run set-password` runs in its own process, so a running server learns
 * of a change by the password file's mtime. On a change the in-memory sessions
 * are dropped and reloaded from disk — where set-password has just deleted
 * them — so "changing the password signs everyone out" holds without a restart.
 */
let passwordMtime = null;

async function revokeIfPasswordChanged() {
  let mtime = null;
  try {
    mtime = (await fs.stat(PASSWORD_FILE)).mtimeMs;
  } catch { /* no password file: nothing can sign in anyway */ }
  if (passwordMtime !== null && mtime !== passwordMtime) sessions = null;
  passwordMtime = mtime;
}

export async function identify(req) {
  const token = cookieToken(req);
  if (!token) return null;
  await revokeIfPasswordChanged();
  const all = await loadSessions();
  const key = digest(token);
  const s = all.get(key);
  if (!s) return null;
  const now = Date.now();
  if (now - s.seen > TTL_MS) {
    all.delete(key);
    await saveSessions();
    return null;
  }
  s.seen = now;
  if (now - (s.persisted ?? 0) > PERSIST_EVERY_MS) await saveSessions();
  return { login: 'owner', name: null };
}

export const missingIdentityMessage = 'Not signed in.';

/* ---------------- throttle ---------------- */

/*
 * Two limits. Per client: 5 failures in 15 minutes locks that client out for
 * the rest of the window. Global: 20 failures in 15 minutes from anyone locks
 * sign-in for everyone — a distributed guesser gets 20 tries per quarter hour,
 * not 20 per address. Behind a reverse proxy every request arrives from the
 * proxy, so the client address comes from X-Forwarded-For only when
 * AAA_BEHIND_TLS_PROXY says a proxy is there to set it.
 */
const WINDOW_MS = 15 * 60 * 1000;
const PER_CLIENT = 5;
const GLOBAL = 20;
const failures = new Map();   // client -> [timestamps]
let globalFailures = [];

function clientOf(req) {
  if (BEHIND_TLS_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function recent(list, now) {
  return list.filter((t) => now - t < WINDOW_MS);
}

/** Seconds until the caller may try again, or 0. */
function lockedFor(client, now = Date.now()) {
  globalFailures = recent(globalFailures, now);
  const mine = recent(failures.get(client) ?? [], now);
  failures.set(client, mine);
  const blockers = [];
  if (mine.length >= PER_CLIENT) blockers.push(mine[mine.length - PER_CLIENT]);
  if (globalFailures.length >= GLOBAL) blockers.push(globalFailures[globalFailures.length - GLOBAL]);
  if (!blockers.length) return 0;
  return Math.ceil((Math.max(...blockers) + WINDOW_MS - now) / 1000);
}

function recordFailure(client, now = Date.now()) {
  failures.set(client, [...(failures.get(client) ?? []), now]);
  globalFailures.push(now);
}

/* ---------------- routes ---------------- */

export async function handleRoute(req, res, route) {
  if (route === '/api/auth/login' && req.method === 'POST') {
    const client = clientOf(req);
    const wait = lockedFor(client);
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      sendError(res, 429, `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`);
      return true;
    }
    const body = await readJsonBody(req);
    const ok = await verifyPassword(body.password, await storedHash());
    if (!ok) {
      recordFailure(client);
      console.warn(`[aaa] failed sign-in from ${client}`);
      sendError(res, 401, 'Wrong password.');
      return true;
    }
    failures.delete(client);
    // Otherwise a login after a password change would re-save revoked sessions.
    await revokeIfPasswordChanged();
    const token = crypto.randomBytes(32).toString('base64url');
    const all = await loadSessions();
    const now = Date.now();
    all.set(digest(token), { created: now, seen: now, persisted: 0 });
    await saveSessions();
    res.setHeader('Set-Cookie', sessionCookie(token, 400 * 24 * 60 * 60));
    console.log(`[aaa] signed in from ${client}`);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (route === '/api/auth/logout' && req.method === 'POST') {
    const token = cookieToken(req);
    if (token) {
      await revokeIfPasswordChanged();
      const all = await loadSessions();
      if (all.delete(digest(token))) await saveSessions();
    }
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

// Exposed for tools/check-auth.js only.
export const _test = { lockedFor, recordFailure, cookieToken, PER_CLIENT, GLOBAL, WINDOW_MS };
