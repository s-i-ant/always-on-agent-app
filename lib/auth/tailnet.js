/**
 * Which tailnet device a request came from.
 *
 * Tailscale Serve sets `X-Forwarded-For` to the client's tailnet address
 * (verified 2026-09-28 against a scratch listener behind `tailscale serve`).
 * That address belongs to the device, not the app install, so it survives a
 * PWA reinstall — which is exactly what push needs to tell "same phone, new
 * token" from "another device".
 *
 * The header is only trustworthy because the server binds 127.0.0.1 and the
 * only way in is Serve. Anything that is not a tailnet address is ignored, so
 * a forged or missing header degrades to "unknown device", never to a match.
 */

import { execFile } from 'node:child_process';

const WHOIS_TIMEOUT_MS = 3000;
const names = new Map();   // ip -> machine name; stable for the life of the process

/** Tailscale's CGNAT range (100.64.0.0/10) or its IPv6 ULA prefix. */
function isTailnetIp(ip) {
  const v4 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(ip);
  if (v4) {
    const second = Number(v4[1]);
    return second >= 64 && second <= 127;
  }
  return /^fd7a:115c:a1e0:/i.test(ip);
}

/** The tailnet IP of the client, or null. */
export function tailnetIpOf(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff !== 'string') return null;
  // Serve is the only proxy, so there is one hop; take the first regardless.
  const ip = xff.split(',')[0].trim();
  return isTailnetIp(ip) ? ip : null;
}

/** Machine name for a tailnet IP via `tailscale whois`, or null. Never throws. */
function machineName(ip) {
  if (names.has(ip)) return Promise.resolve(names.get(ip));
  return new Promise((resolve) => {
    execFile('tailscale', ['whois', '--json', ip], { timeout: WHOIS_TIMEOUT_MS }, (err, stdout) => {
      let name = null;
      if (!err) {
        try {
          const node = JSON.parse(String(stdout))?.Node ?? {};
          name = node.ComputedName || node.Hostinfo?.Hostname || null;
        } catch { /* leave it null */ }
      }
      // Only cache a success: a transient failure should not stick for the
      // process lifetime.
      if (name) names.set(ip, name);
      resolve(name);
    });
  });
}

/** `{ key, name }` (key = tailnet IP) for the requesting device, or null when it cannot be told. */
export async function deviceOf(req) {
  const ip = tailnetIpOf(req);
  if (!ip) return null;
  return { key: ip, name: await machineName(ip) };
}
