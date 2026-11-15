/**
 * Web Push for the installed PWA.
 *
 * iOS 16.4+ supports Web Push, but only for a PWA added to the Home Screen and
 * only over a secure context (HTTPS with a certificate the phone trusts).
 *
 * Two Apple rules shape everything here:
 *
 *  - **No silent push.** Every message must result in a visible notification,
 *    so push cannot be used to quietly sync state.
 *  - **One shot at permission.** If it is declined, the only way back is to
 *    delete and re-add the PWA — so the client must ask from a real tap and
 *    never on load.
 *
 * Delivery itself does not involve the access path: the server posts to the
 * push service, and it reaches the phone. Only *opening* the app from a
 * notification needs the phone to be able to reach the server.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import webpush from 'web-push';

import { DATA_DIR, PUSH_CONTACT } from '../config.js';

const KEYS_FILE = path.join(DATA_DIR, 'vapid-keys.json');
const SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');
const PREFS_FILE = path.join(DATA_DIR, 'push-prefs.json');

let keys = null;
let subs = null;
let prefs = null;

/*
 * Preferences live on the server, not the client.
 *
 * The server is what decides whether to send, so a client-side setting would
 * mute the display while the push still went out — and on iOS a delivered push
 * always shows something. Muting has to happen before the send.
 */
const DEFAULT_PREFS = {
  types: { turn: true, permission: true, question: true, failure: true },
  mutedUntil: null,        // epoch ms, or null for not muted
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
};

/** `mailto:` or `https:` contact, as the VAPID spec requires. */
function vapidSubject() {
  if (!PUSH_CONTACT) {
    const err = new Error('Push needs a contact address: set AAA_PUSH_CONTACT (an email or https URL).');
    err.status = 503;
    throw err;
  }
  if (/^(mailto:|https:\/\/)/i.test(PUSH_CONTACT)) return PUSH_CONTACT;
  return `mailto:${PUSH_CONTACT}`;
}

/**
 * VAPID keys identify this server to the push service. They are generated once
 * and must persist: regenerating invalidates every existing subscription, and
 * the phone would go quiet with no visible error.
 */
async function loadKeys() {
  // Checked first: caching keys before the subject is known would leave
  // web-push unconfigured on every later call.
  const subject = vapidSubject();
  if (keys) return keys;
  try {
    keys = JSON.parse(await fs.readFile(KEYS_FILE, 'utf8'));
  } catch {
    keys = webpush.generateVAPIDKeys();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(KEYS_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  }
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  return keys;
}


async function loadPrefs() {
  if (prefs) return prefs;
  try {
    const raw = JSON.parse(await fs.readFile(PREFS_FILE, 'utf8'));
    prefs = {
      ...DEFAULT_PREFS,
      ...raw,
      types: { ...DEFAULT_PREFS.types, ...(raw.types ?? {}) },
      quietHours: { ...DEFAULT_PREFS.quietHours, ...(raw.quietHours ?? {}) },
    };
  } catch {
    prefs = structuredClone(DEFAULT_PREFS);
  }
  return prefs;
}

export async function getPrefs() {
  const p = await loadPrefs();
  return { ...p, muted: isMuted(p) };
}

export async function setPrefs(patch) {
  await loadPrefs();
  if (patch.types) prefs.types = { ...prefs.types, ...patch.types };
  if (patch.quietHours) prefs.quietHours = { ...prefs.quietHours, ...patch.quietHours };
  if ('mutedUntil' in patch) {
    const v = patch.mutedUntil;
    // `Infinity` does not survive JSON, so an indefinite mute is stored as a
    // far-future timestamp rather than a sentinel that silently becomes null.
    prefs.mutedUntil = v === 'forever' ? Number.MAX_SAFE_INTEGER
      : (Number.isFinite(Number(v)) && Number(v) > Date.now() ? Number(v) : null);
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(PREFS_FILE, JSON.stringify(prefs, null, 2));
  return getPrefs();
}

function isMuted(p) {
  return Boolean(p.mutedUntil && p.mutedUntil > Date.now());
}

/**
 * Quiet hours in the server's local time.
 *
 * Handles a window that crosses midnight (22:00-07:00), where a naive
 * `start <= now <= end` comparison is false for every minute of the night.
 */
const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};

/**
 * Is `mins` inside the window? Exported so the midnight wrap can be tested
 * without stubbing the clock.
 *
 * A window that crosses midnight (22:00-07:00) has `start > end`, where the
 * obvious `mins >= start && mins < end` is false for every minute of the night.
 */
export function inWindow(mins, startHHMM, endHHMM) {
  const start = toMinutes(startHHMM);
  const end = toMinutes(endHHMM);
  if (start === null || end === null || start === end) return false;
  return start < end ? (mins >= start && mins < end) : (mins >= start || mins < end);
}

function inQuietHours(p) {
  if (!p.quietHours?.enabled) return false;
  const now = new Date();
  return inWindow(now.getHours() * 60 + now.getMinutes(), p.quietHours.start, p.quietHours.end);
}

/** Whether a notification of this kind should go out right now. */
export async function shouldNotify(type) {
  const p = await loadPrefs();
  if (isMuted(p)) return false;
  if (inQuietHours(p)) return false;
  return p.types[type] !== false;
}

export async function publicKey() {
  return (await loadKeys()).publicKey;
}

async function loadSubs() {
  if (subs) return subs;
  try {
    subs = JSON.parse(await fs.readFile(SUBS_FILE, 'utf8'));
  } catch {
    subs = [];
  }
  return subs;
}

async function saveSubs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SUBS_FILE, JSON.stringify(subs, null, 2), { mode: 0o600 });
}

/**
 * Register a device's subscription.
 *
 * Keyed by endpoint, and also by device when one is known: a PWA reinstall
 * issues a new token from the same device, and Apple keeps accepting pushes to
 * the old one, so without the device key every reinstall adds an entry that
 * never goes away. `device.key` comes from the access provider when it can
 * identify a machine (Tailscale: the tailnet IP, which survives a reinstall),
 * otherwise from an ID the client keeps in localStorage (which does not). A
 * request with no device (`device` null) falls back to endpoint-only and
 * replaces nothing else.
 *
 * The client calls this on every app open as well as on enable, so the first
 * registration date is kept rather than reset by each re-registration.
 */
export async function addSubscription(sub, device = null) {
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return false;
  await loadSubs();
  const same = subs.find((s) => s.endpoint === sub.endpoint);
  const replaced = device?.key
    ? subs.filter((s) => s.endpoint !== sub.endpoint && s.device?.key === device.key).length
    : 0;
  subs = subs.filter((s) => s.endpoint !== sub.endpoint
    && !(device?.key && s.device?.key === device.key));
  subs.push({
    endpoint: sub.endpoint,
    keys: sub.keys,
    addedAt: same?.addedAt ?? Date.now(),
    seenAt: Date.now(),
    device: device?.key ? { key: device.key, name: device.name ?? same?.device?.name ?? null } : (same?.device ?? null),
  });
  await saveSubs();
  if (replaced) console.log(`push: replaced ${replaced} stale subscription(s) for ${device.name ?? device.key}`);
  return true;
}

export async function removeSubscription(endpoint) {
  await loadSubs();
  const before = subs.length;
  subs = subs.filter((s) => s.endpoint !== endpoint);
  if (subs.length !== before) await saveSubs();
  return before !== subs.length;
}

export async function subscriptionCount() {
  return (await loadSubs()).length;
}

/** Registered devices, with enough detail to recognise one without exposing it. */
export async function listDevices() {
  await loadSubs();
  return subs.map((s) => ({
    // The tail of the endpoint is the only distinguishing part, and the whole
    // token is a credential — a fragment is enough to tell two devices apart.
    id: s.endpoint.slice(-12),
    endpoint: s.endpoint,
    service: (() => {
      try { return new URL(s.endpoint).hostname; } catch { return 'unknown'; }
    })(),
    addedAt: s.addedAt ?? null,
    seenAt: s.seenAt ?? null,
    name: s.device?.name ?? null,
  }));
}

/** Drop everything except the endpoint given. */
export async function keepOnly(endpoint) {
  await loadSubs();
  const before = subs.length;
  subs = subs.filter((s) => s.endpoint === endpoint);
  await saveSubs();
  return before - subs.length;
}

/*
 * There is deliberately no "probe every device" prune.
 *
 * iOS must display every push it delivers, so a probe aimed at finding dead
 * tokens would visibly buzz the live ones. Two mechanisms cover it instead:
 * `keepOnly()` above, the per-device replacement in `addSubscription()`, and
 * the automatic drop of 404/410/BadWebPushToken inside sendPush. The last one
 * alone was not enough: seven entries for two devices accumulated over eight
 * days, so Apple evidently keeps accepting pushes to a deleted PWA's token.
 */

export async function sendPush({ title, body, tag, url = '/', data = {}, type = null }) {
  // `type: null` is a deliberate bypass for the Settings test button — muting
  // should not make "Send test" look broken.
  if (type && !(await shouldNotify(type))) return { sent: 0, failed: 0, suppressed: true };
  await loadKeys();
  await loadSubs();
  if (!subs.length) return { sent: 0, failed: 0 };

  const payload = JSON.stringify({ title, body, tag, url, data });
  let sent = 0;
  const dead = [];
  const failures = [];

  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, {
        TTL: 600,          // a stale "turn finished" helps nobody
        urgency: 'high',
      });
      sent += 1;
    } catch (err) {
      // 404/410 are the standard "gone" codes. Apple also answers 400 with
      // `BadWebPushToken` for a token it no longer recognises — matched on the
      // body rather than the bare 400, so a payload bug of ours cannot quietly
      // delete every working subscription.
      const gone = err?.statusCode === 404 || err?.statusCode === 410
        || (err?.statusCode === 400 && String(err?.body ?? '').includes('BadWebPushToken'));
      if (gone) dead.push(s.endpoint);
      const reason = /"reason"\s*:\s*"([^"]+)"/.exec(String(err?.body ?? ''))?.[1];
      failures.push(`${s.device?.name ?? s.endpoint.slice(-12)}=${err?.statusCode ?? err?.code ?? 'error'}`
        + (reason ? ` ${reason}` : ''));
    }
  }));

  const total = subs.length;
  if (dead.length) {
    subs = subs.filter((s) => !dead.includes(s.endpoint));
    await saveSubs();
  }
  // One line per send. Evidence for whether Apple ever rejects a stale token,
  // which decides whether the automatic drop does anything in practice.
  console.log(`push: ${tag ?? type ?? 'untagged'} sent=${sent}/${total} dropped=${dead.length}`
    + (failures.length ? ` failures=[${failures.join(', ')}]` : ''));
  return { sent, failed: total - sent, dropped: dead.length };
}
