/*
 * Pure helpers for chat task lists, kept apart from app.js so they can be
 * checked from Node (tools/test-todos.js). No DOM, no network.
 */

/** The block appended to a message when the open tasks are attached. */
export function todoAttachBlock(items) {
  const open = items.filter((t) => !t.done);
  if (!open.length) return '';
  return 'My open tasks for this chat (my goals, for steering — track your own work separately):\n'
    + open.map((t) => `${'  '.repeat(t.depth ?? 0)}- ${t.text}`).join('\n');
}

/** "3 of 5 done" plus the item Claude is on, for the Claude's plan header. */
export function planProgress(items = []) {
  const done = items.filter((t) => t.status === 'completed').length;
  const current = items.find((t) => t.status === 'in_progress') ?? null;
  return { done, total: items.length, current };
}

/** Move one entry; returns a new array. */
export function moveItem(list, from, to) {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [it] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, it);
  return out;
}

/**
 * Re-point a queued edit's `key`s at a fresher read.
 *
 * A key is the task's position in the file as last read; the server uses it to
 * keep notes under their task. When an edit was queued behind another save,
 * its keys refer to the older read, so each is re-matched by text against the
 * fresh items. Unmatched keys become null — the task still saves; only a note
 * under it, if any, falls to the end of the list rather than being lost.
 */
export function remapKeys(desired, fresh) {
  const used = new Set();
  return desired.map((d) => {
    if (d.key === null || d.key === undefined) return { ...d, key: null };
    const hit = fresh.find((f) => !used.has(f.key) && f.text === d.text);
    if (hit) { used.add(hit.key); return { ...d, key: hit.key }; }
    return { ...d, key: null };
  });
}
