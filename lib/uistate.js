import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { DATA_DIR } from '../config.js';
import { projectSettings } from './settings.js';

/*
 * Cross-device UI state: the open-tab strip and the app preferences.
 *
 * Both used to live in each browser's localStorage, so the phone and the
 * desktop each had their own tabs, font and defaults. They now live here and
 * every device reads the same copy.
 *
 * `rev` is a change counter covering this file AND chat metadata (rename, pin,
 * group, archive), which lives in session-names.json. Clients poll it and
 * reload when it moves, so a pin on one device shows on the other without
 * opening the drawer. It is prefixed with a per-process id: the counter is
 * in-memory, and a restart must never hand out a value a client has already
 * seen.
 */
const FILE = path.join(DATA_DIR, 'ui-state.json');
const BOOT = crypto.randomBytes(4).toString('hex');
const MAX_TABS = 10;
const MAX_SEEN = 200;   // v74: newest "last seen" stamps kept; older ones fold into `floor`

/*
 * Allowlist, not a free-form bag: anything a client can write here is replayed
 * to every other device, so the shape is fixed and every value is clamped.
 */
const PREF_KEYS = {
  model: 'string',
  effort: 'string',
  permissionMode: 'string',
  runAgent: 'string',
  font: 'string',          // pre-v65 key; still accepted from old clients, no longer read
  readingFont: 'string',
  status: 'object',
};
const STATUS_KEYS = ['enabled', 'tint', 'blur', 'alert', 'autoScroll'];

let counter = 0;
let metaCounter = 0;   // chat-list changes only: rename, pin, group, archive
let cache = null;
let writing = Promise.resolve();

export function currentRev() {
  return `${BOOT}.${counter}`;
}

/*
 * v99: live sync. Every connected device holds one `/api/sync-events` stream
 * and is told the moment shared state moves — a tab opened or closed, a
 * rename, a turn finishing elsewhere — instead of finding out on its next
 * 30-second poll. Events carry no state, only "look again": the device pulls
 * `/api/ui-state` (or the chat) as before, so a missed event costs nothing
 * the poll won't repair.
 */
const listeners = new Set();

export function onSyncEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function announce(type, data = {}) {
  for (const fn of listeners) {
    try { fn(type, data); } catch { /* one dead stream must not stop the rest */ }
  }
}

/**
 * Chat metadata changed; let clients know. Counted separately as `metaRev`
 * because a device's own push reply also advances `rev` — if both lived in one
 * counter, a pin elsewhere could be absorbed by that reply and never trigger a
 * chat-list reload.
 */
export function bumpRev() {
  counter += 1;
  metaCounter += 1;
  announce('rev', { rev: currentRev() });
  return currentRev();
}

async function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await fs.readFile(FILE, 'utf8'));
    cache = {
      tabs: Array.isArray(raw.tabs) ? raw.tabs.map(cleanTab).filter(Boolean) : null,
      prefs: cleanPrefs(raw.prefs ?? {}),
      seen: cleanSeen(raw.seen),
      orders: cleanOrders(raw.orders),
    };
  } catch {
    // `tabs: null` means "never stored", which tells the first device to
    // donate its own tabs rather than adopt an empty set.
    cache = { tabs: null, prefs: {}, seen: null, orders: {} };
  }
  // First run with v74: everything before now counts as seen, so the Inbox
  // doesn't open with every chat ever had as an "unread reply".
  if (!cache.seen) cache.seen = { floor: new Date().toISOString(), at: {} };
  return cache;
}

function persist(state) {
  // Serialised so two quick writes can't interleave and truncate the file.
  writing = writing.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2));
    await fs.rename(tmp, FILE);
  }).catch(() => { /* next write retries; the cache stays authoritative */ });
  return writing;
}

const ID_RE = /^[A-Za-z0-9-]{8,64}$/;

function cleanTab(t) {
  if (!t || typeof t.id !== 'string' || !ID_RE.test(t.id)) return null;
  const title = typeof t.title === 'string' ? t.title.slice(0, 120) : null;
  return { id: t.id, title };
}

function cleanPrefs(input) {
  const out = {};
  for (const [key, type] of Object.entries(PREF_KEYS)) {
    if (!(key in input)) continue;
    const v = input[key];
    if (type === 'string') {
      if (v === null || v === '') out[key] = v;
      else if (typeof v === 'string') out[key] = v.slice(0, 80);
    } else if (key === 'status' && v && typeof v === 'object') {
      out.status = {};
      for (const k of STATUS_KEYS) if (typeof v[k] === 'boolean') out.status[k] = v[k];
    }
  }
  return out;
}

/*
 * v74: when each chat was last on screen, on any device — the Inbox's
 * "unread replies". Stamped with the SERVER's clock (markSeen), never a
 * device's: unread is "transcript mtime > seen", both from this host, so a
 * phone whose clock drifts can't hide or invent a reply. `floor` covers chats
 * with no stamp: before it, seen.
 */
function cleanSeen(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.floor !== 'string') return null;
  const at = {};
  for (const [id, t] of Object.entries(raw.at ?? {})) {
    if (ID_RE.test(id) && typeof t === 'string' && !Number.isNaN(Date.parse(t))) at[id] = t;
  }
  return clampSeen({ floor: raw.floor, at });
}

/*
 * v95: the order you dragged lists into — Pinned, Projects, the Inbox sections,
 * each project's one-off chats. Open chats are not here: their order is the tab
 * order above. Ids are session ids or project folder names; the client applies
 * them ("new on top", then this order), so an unknown id is simply unused.
 */
export const MAX_ORDER_KEYS = 60;
export const MAX_ORDER_IDS = 300;
const ORDER_KEY_RE = /^(pinned|projects|inbox-asks|inbox-unread|oneoff:[^\u0000-\u001f]{1,160})$/;

function cleanIds(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seenIds = new Set();
  for (const id of list) {
    if (typeof id !== 'string' || !id || id.length > 200 || /[\u0000-\u001f]/.test(id) || seenIds.has(id)) continue;
    seenIds.add(id);
    out.push(id);
    if (out.length >= MAX_ORDER_IDS) break;
  }
  return out;
}

/** Stored or incoming orders → only allowlisted keys, clamped. Pure. */
export function cleanOrders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, list] of Object.entries(raw)) {
    if (!ORDER_KEY_RE.test(key)) continue;
    const ids = cleanIds(list);
    if (ids) out[key] = ids;
  }
  return trimOrders(out);
}

function trimOrders(orders) {
  const keys = Object.keys(orders);
  // Oldest-set keys go first: applyOrders re-inserts a key it changes.
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ORDER_KEYS))) delete orders[key];
  return orders;
}

/** Patch: each key sent replaces that list; an empty list removes it. Pure. */
export function applyOrders(current, patch) {
  const next = { ...current };
  for (const [key, ids] of Object.entries(cleanOrders(patch))) {
    delete next[key];
    if (ids.length) next[key] = ids;
  }
  return trimOrders(next);
}

/** Keep the newest MAX_SEEN stamps; the newest one dropped becomes the floor. Pure. */
export function clampSeen(seen, max = MAX_SEEN) {
  const entries = Object.entries(seen.at).sort((a, b) => b[1].localeCompare(a[1]));
  if (entries.length <= max) return seen;
  const dropped = entries.slice(max);
  const floor = [seen.floor, dropped[0][1]].sort().at(-1);
  return { floor, at: Object.fromEntries(entries.slice(0, max)) };
}

/** Mark chats as seen now. Pure apart from the clock; returns the new state. */
export function applySeen(seen, ids, now = new Date().toISOString()) {
  const at = { ...seen.at };
  for (const id of ids) if (typeof id === 'string' && ID_RE.test(id)) at[id] = now;
  return clampSeen({ floor: seen.floor, at });
}

export async function getUiState() {
  const s = await load();
  // `projects` rides along so a Projects switch on one device reaches the others
  // (POST /api/projects/setup bumps the rev). Read-only here: lib/settings.js owns it.
  return {
    rev: currentRev(), metaRev: `${BOOT}.${metaCounter}`, tabs: s.tabs, prefs: s.prefs, seen: s.seen,
    orders: s.orders, projects: projectSettings(),
  };
}

/**
 * Apply one device's changes.
 *
 * Tabs arrive as a diff against what that device last saw — ids opened, ids
 * closed, and its preferred order — never as a whole list. A whole-list write
 * is last-writer-wins: a phone holding a stale list would reopen every tab the
 * desktop had just closed. With a diff, an open on one device and a close on
 * the other both survive.
 *
 * Prefs are a shallow patch: only the keys sent change.
 */
export async function updateUiState({ tabs, prefs, seen, orders } = {}) {
  const s = await load();
  let changed = false;

  if (tabs && typeof tabs === 'object') {
    const remove = new Set((Array.isArray(tabs.remove) ? tabs.remove : []).filter((id) => typeof id === 'string'));
    const add = (Array.isArray(tabs.add) ? tabs.add : []).map(cleanTab).filter(Boolean);
    const order = (Array.isArray(tabs.order) ? tabs.order : []).filter((id) => typeof id === 'string');
    const titles = new Map(add.map((t) => [t.id, t.title]));
    if (Array.isArray(tabs.titles)) {
      for (const t of tabs.titles.map(cleanTab).filter(Boolean)) titles.set(t.id, t.title);
    }

    const current = s.tabs ?? [];
    let list = current.filter((t) => !remove.has(t.id));
    for (const t of add) if (!remove.has(t.id) && !list.some((x) => x.id === t.id)) list.push(t);
    list = list.map((t) => (titles.has(t.id) && titles.get(t.id) ? { ...t, title: titles.get(t.id) } : t));

    // The client's order applies only among the slots its ordered ids already
    // occupy. A tab opened elsewhere since it last synced keeps its slot, and a
    // tab this request adds stays at the end where it was appended.
    const rank = new Map(order.map((id, i) => [id, i]));
    const slots = list.map((t, i) => (rank.has(t.id) ? i : -1)).filter((i) => i !== -1);
    const ranked = slots.map((i) => list[i]).sort((a, b) => rank.get(a.id) - rank.get(b.id));
    slots.forEach((slot, n) => { list[slot] = ranked[n]; });
    if (list.length > MAX_TABS) list = list.slice(list.length - MAX_TABS);

    if (s.tabs === null || JSON.stringify(list) !== JSON.stringify(current)) {
      s.tabs = list;
      changed = true;
    }
  }

  if (prefs && typeof prefs === 'object') {
    const patch = cleanPrefs(prefs);
    const next = { ...s.prefs, ...patch };
    if (patch.status) next.status = { ...(s.prefs.status ?? {}), ...patch.status };
    if (JSON.stringify(next) !== JSON.stringify(s.prefs)) {
      s.prefs = next;
      changed = true;
    }
  }

  // v74: `seen: { ids: [...] }` — chats now on screen. Server time, see cleanSeen.
  if (seen && Array.isArray(seen.ids) && seen.ids.length) {
    s.seen = applySeen(s.seen, seen.ids.slice(0, 50));
    changed = true;
  }

  if (orders && typeof orders === 'object') {
    const next = applyOrders(s.orders, orders);
    if (JSON.stringify(next) !== JSON.stringify(s.orders)) {
      s.orders = next;
      changed = true;
    }
  }

  if (changed) {
    counter += 1;
    await persist(s);
    announce('rev', { rev: currentRev() });
  }
  return getUiState();
}
