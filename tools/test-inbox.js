/*
 * Checks for the Inbox's "seen" store (v74): server-stamped last-seen times,
 * clamped to the newest MAX_SEEN with older ones folded into `floor`.
 * Pure functions only; nothing touches data/.
 * Run with `node tools/test-inbox.js`. Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict';

import { applySeen, clampSeen } from '../lib/uistate.js';

let n = 0;
function check(name, fn) { fn(); n += 1; console.log(`ok ${n} - ${name}`); }

const FLOOR = '2026-10-01T00:00:00.000Z';
const NOW = '2026-10-04T05:00:00.000Z';

check('applySeen stamps valid ids with the given (server) time, ignores bad ids', () => {
  const s = applySeen({ floor: FLOOR, at: {} }, ['aaaaaaaa-1111', 'not an id', '../x', 42], NOW);
  assert.deepEqual(s, { floor: FLOOR, at: { 'aaaaaaaa-1111': NOW } });
});

check('applySeen restamps an id already seen, and leaves the input untouched', () => {
  const before = { floor: FLOOR, at: { 'aaaaaaaa-1111': FLOOR } };
  const after = applySeen(before, ['aaaaaaaa-1111'], NOW);
  assert.equal(after.at['aaaaaaaa-1111'], NOW);
  assert.equal(before.at['aaaaaaaa-1111'], FLOOR);
});

check('clampSeen keeps the newest stamps; the newest dropped one becomes the floor', () => {
  const at = {};
  for (let i = 1; i <= 5; i += 1) at[`cccccccc-${i}`] = `2026-10-0${i}T00:00:00.000Z`;
  const s = clampSeen({ floor: '2026-09-01T00:00:00.000Z', at }, 3);
  assert.deepEqual(Object.keys(s.at).sort(), ['cccccccc-3', 'cccccccc-4', 'cccccccc-5']);
  assert.equal(s.floor, '2026-10-02T00:00:00.000Z');
});

check('clampSeen never moves the floor backwards', () => {
  const s = clampSeen({ floor: '2026-12-01T00:00:00.000Z', at: { 'dddddddd-1': '2026-10-01T00:00:00.000Z', 'dddddddd-2': '2026-10-02T00:00:00.000Z' } }, 1);
  assert.equal(s.floor, '2026-12-01T00:00:00.000Z');
});

check('under the cap nothing changes', () => {
  const s = { floor: FLOOR, at: { 'eeeeeeee-1': NOW } };
  assert.equal(clampSeen(s, 3), s);
});

console.log(`\n${n} checks passed`);
