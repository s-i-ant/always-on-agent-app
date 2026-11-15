/*
 * Checks for dragged list orders (v95): the server's allowlist and clamp
 * (lib/uistate.js) and the client's "new on top, then your order" rule
 * (public/order.js). Pure functions only; nothing touches data/.
 * Run with `node tools/test-orders.js`. Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict';

import { cleanOrders, applyOrders, MAX_ORDER_KEYS, MAX_ORDER_IDS } from '../lib/uistate.js';
import { applyOrder } from '../public/order.js';

let n = 0;
function check(name, fn) { fn(); n += 1; console.log(`ok ${n} - ${name}`); }

check('cleanOrders keeps only allowlisted keys', () => {
  const out = cleanOrders({ pinned: ['a'], projects: ['p'], 'inbox-asks': ['q'], 'inbox-unread': ['u'],
    'oneoff:01--claude-code-mobile': ['s'], tabs: ['x'], '__proto__': ['y'], 'oneoff:': ['z'], prefs: { a: 1 } });
  assert.deepEqual(Object.keys(out).sort(), ['inbox-asks', 'inbox-unread', 'oneoff:01--claude-code-mobile', 'pinned', 'projects']);
});

check('cleanOrders drops non-strings, empties, long ids, control chars and duplicates', () => {
  const out = cleanOrders({ pinned: ['a', 42, '', 'x'.repeat(201), 'b\nc', 'a', null, 'b'] });
  assert.deepEqual(out.pinned, ['a', 'b']);
});

check('cleanOrders rejects non-object input and non-array lists', () => {
  assert.deepEqual(cleanOrders(null), {});
  assert.deepEqual(cleanOrders(['pinned']), {});
  assert.deepEqual(cleanOrders({ pinned: 'a,b' }), {});
});

check(`a list is clamped to ${MAX_ORDER_IDS} ids`, () => {
  const ids = Array.from({ length: MAX_ORDER_IDS + 50 }, (_, i) => `id-${i}`);
  assert.equal(cleanOrders({ pinned: ids }).pinned.length, MAX_ORDER_IDS);
});

check('applyOrders replaces the keys sent, keeps the rest, and leaves the input untouched', () => {
  const before = { pinned: ['a', 'b'], projects: ['p'] };
  const after = applyOrders(before, { pinned: ['b', 'a'] });
  assert.deepEqual(after, { projects: ['p'], pinned: ['b', 'a'] });
  assert.deepEqual(before, { pinned: ['a', 'b'], projects: ['p'] });
});

check('an empty list removes its key', () => {
  assert.deepEqual(applyOrders({ pinned: ['a'], projects: ['p'] }, { pinned: [] }), { projects: ['p'] });
});

check(`at most ${MAX_ORDER_KEYS} keys; the least recently set go first`, () => {
  let s = {};
  for (let i = 0; i < MAX_ORDER_KEYS + 5; i++) s = applyOrders(s, { [`oneoff:p${i}`]: ['x'] });
  s = applyOrders(s, { 'oneoff:p5': ['y'] });   // touched again: now newest
  s = applyOrders(s, { pinned: ['z'] });
  assert.equal(Object.keys(s).length, MAX_ORDER_KEYS);
  assert.ok(s['oneoff:p5'] && s.pinned && !s['oneoff:p6']);
});

const items = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
const ids = (list) => list.map((x) => x.id).join('');

check('applyOrder with no saved order keeps the default order', () => {
  assert.equal(ids(applyOrder(undefined, items, (x) => x.id)), 'abcd');
  assert.equal(ids(applyOrder([], items, (x) => x.id)), 'abcd');
});

check('applyOrder follows the saved order', () => {
  assert.equal(ids(applyOrder(['d', 'c', 'b', 'a'], items, (x) => x.id)), 'dcba');
});

check('applyOrder puts new items on top, in default order, then the saved order', () => {
  assert.equal(ids(applyOrder(['c', 'a'], items, (x) => x.id)), 'bdca');
});

check('applyOrder skips saved ids that no longer exist', () => {
  assert.equal(ids(applyOrder(['gone', 'b', 'a', 'x'], items, (x) => x.id)), 'cdba');
});

console.log(`all ${n} checks passed`);
