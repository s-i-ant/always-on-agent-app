/*
 * The device copy (v72): the chat list, projects and recently opened
 * transcripts, kept in IndexedDB so launch and opening a chat paint at once.
 * The server stays the source of truth: everything read from here is
 * revalidated and replaced when it has changed.
 *
 * Every call fails soft. Private browsing, a full disk or an iOS storage
 * eviction just means the app behaves as it did before v72: it waits for the
 * network.
 *
 * Holds the server's shapes, not the client's, so a new app build never has
 * to migrate it.
 */

const DB_NAME = 'aaa-cache';
const STORE = 'kv';
const RECENT_KEY = 'recent';
export const MAX_TRANSCRIPTS = 15;

let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbp;
}

function run(mode, fn) {
  return db().then((d) => new Promise((resolve) => {
    if (!d) { resolve(undefined); return; }
    try {
      const tx = d.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  }));
}

export function get(key) {
  return run('readonly', (s) => s.get(key));
}

export function set(key, value) {
  return run('readwrite', (s) => s.put(value, key));
}

export function del(key) {
  return run('readwrite', (s) => s.delete(key));
}

/** A chat's transcript as `/api/sessions/:id` returned it, or undefined. */
export function getTranscript(id) {
  return get(`t:${id}`);
}

/**
 * Keep a transcript, most recent first, dropping the oldest beyond
 * MAX_TRANSCRIPTS. Writes are small enough to do on every open.
 */
export async function putTranscript(id, session) {
  const recent = ((await get(RECENT_KEY)) ?? []).filter((x) => x !== id);
  recent.unshift(id);
  const evicted = recent.splice(MAX_TRANSCRIPTS);
  await set(`t:${id}`, session);
  await set(RECENT_KEY, recent);
  for (const old of evicted) await del(`t:${old}`);
}
