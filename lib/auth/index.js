/**
 * Access providers: the one place that decides who a request is.
 *
 * The rest of the app never looks at headers or cookies. It asks
 * `authenticate(req)` and gets `{ login, name }` or null. Which provider
 * answers is `AAA_AUTH_PROVIDER`:
 *
 *   tailscale          identity header injected by `tailscale serve`
 *   cloudflare-access  signed JWT from Cloudflare Access, verified here
 *   password           the app's own sign-in and session cookie
 *
 * Header providers are only as trustworthy as the claim that their proxy is
 * the sole route in, so `startupErrors()` refuses to run them on anything but
 * loopback. The password provider refuses a non-loopback bind without TLS.
 */

import fs from 'node:fs';

import {
  AUTH_PROVIDER, HOST, ALLOWED_USER, CF_TEAM_DOMAIN, CF_AUD,
  TLS_CERT, TLS_KEY, BEHIND_TLS_PROXY,
} from '../../config.js';
import { sendJson } from '../http.js';
import * as tailscale from './tailscale.js';
import * as cloudflareAccess from './cloudflare-access.js';
import * as password from './password.js';

const PROVIDERS = {
  tailscale,
  'cloudflare-access': cloudflareAccess,
  password,
};

export const provider = PROVIDERS[AUTH_PROVIDER] ?? null;

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
export const isLoopback = (host) => LOOPBACK.has(String(host).toLowerCase());

export const tlsConfigured = Boolean(TLS_CERT && TLS_KEY);

/** Everything wrong with the access configuration, so start-up can refuse with all of it at once. */
export function startupErrors() {
  const errors = [];
  if (!provider) {
    errors.push(AUTH_PROVIDER
      ? `AAA_AUTH_PROVIDER "${AUTH_PROVIDER}" is not one of: ${Object.keys(PROVIDERS).join(', ')}.`
      : `AAA_AUTH_PROVIDER is not set. Choose one of: ${Object.keys(PROVIDERS).join(', ')}.`);
    return errors;
  }

  if (provider.headerTrust) {
    if (!ALLOWED_USER) errors.push('AAA_ALLOWED_USER is required for this provider: the one identity allowed in.');
    if (ALLOWED_USER.includes(',')) {
      errors.push('AAA_ALLOWED_USER takes a single identity. The app runs on one person\'s Claude sign-in.');
    }
    if (!isLoopback(HOST)) {
      errors.push(`AAA_HOST is ${HOST}, but ${provider.name} trusts headers set by its proxy — that is only safe `
        + 'when the proxy is the sole route in. Bind 127.0.0.1, or use AAA_AUTH_PROVIDER=password.');
    }
    if (tlsConfigured) {
      errors.push(`AAA_TLS_CERT/AAA_TLS_KEY are set, but ${provider.name} terminates TLS itself. Remove them.`);
    }
  }

  if (provider === cloudflareAccess) {
    if (!CF_TEAM_DOMAIN) errors.push('AAA_CF_TEAM_DOMAIN is required, e.g. yourteam.cloudflareaccess.com.');
    if (!CF_AUD) errors.push('AAA_CF_AUD is required: the Application Audience (AUD) tag from Cloudflare Access.');
  }

  if (provider === password) {
    if (!password.passwordIsSet()) errors.push('No password is set. Run: npm run set-password');
    if (!isLoopback(HOST) && !tlsConfigured && !BEHIND_TLS_PROXY) {
      errors.push(`AAA_HOST is ${HOST}, which would send the password and session cookie in the clear. `
        + 'Set AAA_TLS_CERT and AAA_TLS_KEY, or AAA_BEHIND_TLS_PROXY=1 if a proxy terminates TLS.');
    }
    if (Boolean(TLS_CERT) !== Boolean(TLS_KEY)) errors.push('Set both AAA_TLS_CERT and AAA_TLS_KEY, or neither.');
  }

  for (const [name, file] of [['AAA_TLS_CERT', TLS_CERT], ['AAA_TLS_KEY', TLS_KEY]]) {
    if (!file) continue;
    try {
      fs.accessSync(file, fs.constants.R_OK);
    } catch {
      errors.push(`${name} is not readable: ${file}`);
    }
  }
  return errors;
}

/**
 * `{ login, name }` for an authorised request, else null. Header providers
 * also have to match the single allowed identity; a password session is the
 * owner by definition.
 */
export async function authenticate(req) {
  const identity = await provider.identify(req);
  if (!identity) return null;
  if (provider.headerTrust && identity.login !== ALLOWED_USER) return null;
  return identity;
}

/** Why a request was refused, in words that point at the fix. */
export async function refusal(req) {
  const identity = await provider.identify(req);
  if (identity && provider.headerTrust) return `Not authorised: ${identity.login} is not the allowed user.`;
  return provider.missingIdentityMessage;
}

/*
 * Cross-site request forgery guard, for every provider.
 *
 * A proxy that injects identity (Tailscale, Cloudflare) does so for any request
 * the browser sends — including one a malicious page triggers with a form
 * post, which needs no CORS preflight. A state-changing request must therefore
 * prove it came from this app's own pages: browsers always send `Origin` on a
 * cross-origin POST, and on same-origin fetches too, so a mismatched Origin is
 * refused. A missing Origin (curl, server-side tools) is allowed; those can't
 * ride on a victim's browser session.
 */
export function crossSiteRefusal(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '') return null;
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return 'Refused: malformed Origin.';
  }
  const hosts = [req.headers['x-forwarded-host'], req.headers.host]
    .filter((h) => typeof h === 'string')
    .map((h) => h.split(',')[0].trim().toLowerCase());
  return hosts.includes(originHost) ? null : 'Refused: cross-site request.';
}

/** Device identity for push, when the provider can supply one. */
export async function deviceOf(req, clientDeviceId) {
  if (provider.deviceOf) {
    const device = await provider.deviceOf(req);
    if (device) return device;
  }
  if (typeof clientDeviceId === 'string' && /^[0-9a-f-]{36}$/i.test(clientDeviceId)) {
    return { key: `client:${clientDeviceId.toLowerCase()}`, name: null };
  }
  return null;
}

/**
 * Routes reachable before authentication. `/api/auth/state` tells the client
 * whether to show a sign-in screen; the password provider adds login/logout.
 * Returns true when it handled the request.
 */
export async function handleAuthRoute(req, res, route) {
  if (route === '/api/auth/state' && req.method === 'GET') {
    const identity = await authenticate(req);
    sendJson(res, 200, {
      provider: provider.name,
      authenticated: Boolean(identity),
      canSignIn: provider === password,
    });
    return true;
  }
  if (provider.handleRoute) return provider.handleRoute(req, res, route);
  return false;
}
