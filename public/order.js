/**
 * v95: a list in the order you dragged it into. Pure; shared by app.js and
 * tools/test-orders.js.
 *
 * Items not in the saved order come first, in the list's default order (new on
 * top, until you move them); then the saved sequence. Ids in the saved order
 * that no longer exist are skipped, and dropped the next time the list is saved.
 */
export function applyOrder(saved, items, idOf) {
  if (!saved?.length) return items.slice();
  const rank = new Map(saved.map((id, i) => [id, i]));
  const fresh = items.filter((it) => !rank.has(idOf(it)));
  const known = items.filter((it) => rank.has(idOf(it)))
    .sort((a, b) => rank.get(idOf(a)) - rank.get(idOf(b)));
  return [...fresh, ...known];
}
