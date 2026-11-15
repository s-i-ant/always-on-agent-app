/**
 * Tailscale provider.
 *
 * `tailscale serve` injects these headers on tailnet traffic and, critically,
 * does NOT inject them on Funnel traffic. Combined with binding to loopback
 * (enforced at start-up), that means: if Funnel were ever enabled on this
 * machine, the header would be absent and every API request would be
 * rejected. Public exposure fails closed.
 */

import { deviceOf as tailnetDeviceOf } from './tailnet.js';

export const name = 'tailscale';
export const headerTrust = true;

export function identify(req) {
  const login = req.headers['tailscale-user-login'];
  if (typeof login !== 'string' || !login.trim()) return null;
  const display = req.headers['tailscale-user-name'];
  return {
    login: login.trim().toLowerCase(),
    name: typeof display === 'string' ? display : null,
  };
}

export const missingIdentityMessage =
  'Not authorised: no Tailscale identity header. Reach this app through `tailscale serve` on your tailnet.';

/** The tailnet IP identifies the machine, and survives a PWA reinstall. */
export const deviceOf = tailnetDeviceOf;
