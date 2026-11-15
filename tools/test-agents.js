/*
 * Checks for agent health (v72): schedule parsing, next run, the longest
 * allowed gap, and the health states. Pure; reads no units or transcripts.
 * Run with `node tools/test-agents.js`. Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict';

import { parseCalendar, nextOccurrence, longestGapMs } from '../public/schedule.js';
import { agentHealth } from '../lib/agents.js';

let n = 0;
function check(name, fn) { fn(); n += 1; console.log(`ok ${n} - ${name}`); }
const H = 3600 * 1000;

check('calendar shapes the agents use; anything else is null, not a guess', () => {
  assert.deepEqual(parseCalendar('*-*-* 17:30:00'), { days: null, hours: [17], minute: 30 });
  assert.equal(parseCalendar('*-*-* 07..21:00:00').hours.length, 15);
  assert.deepEqual([...parseCalendar('Mon..Fri *-*-* 09:00:00').days].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCalendar('Sat..Mon *-*-* 09:00:00').days].sort(), [0, 1, 6], 'wraps the week');
  for (const bad of ['weekly', '2026-*-* 09:00:00', 'Funday *-*-* 09:00', null]) assert.equal(parseCalendar(bad), null, String(bad));
});

check('next run: later today, tomorrow, or next week', () => {
  const sun = new Date(2026, 9, 4, 14, 50);   // Sunday 2:50 PM
  assert.equal(nextOccurrence('*-*-* 07..21:00:00', sun).getHours(), 15);
  assert.equal(nextOccurrence('*-*-* 07..21:00:00', new Date(2026, 9, 4, 21, 30)).getDate(), 5);
  assert.equal(nextOccurrence('Sun *-*-* 13:00:00', sun).getDate(), 11);
  assert.equal(nextOccurrence('Mon *-*-* 06:00:00', sun).getDate(), 5);
  assert.equal(nextOccurrence('nonsense', sun), null);
});

check('longest gap: overnight for an hour range, a week for one weekday', () => {
  assert.equal(longestGapMs('*-*-* 07..21:00:00'), 10 * H);
  assert.equal(longestGapMs('*-*-* 17:30:00'), 24 * H);
  assert.equal(longestGapMs('Mon..Fri *-*-* 09:00:00'), 72 * H);
  assert.equal(longestGapMs('Sun *-*-* 13:00:00'), 168 * H);
});

check('health: moved, paused, no runs, healthy, overdue', () => {
  const now = new Date(2026, 9, 4, 15, 0).getTime();
  const weekly = [{ enabled: true, schedule: 'Mon *-*-* 06:00:00' }];
  const off = [{ enabled: false, schedule: '*-*-* 08:00:00' }];
  assert.equal(agentHealth({ units: off, elsewhere: 'another-host', lastRunAt: null, now }).state, 'moved');
  assert.equal(agentHealth({ units: off, lastRunAt: new Date(now).toISOString(), now }).state, 'paused');
  assert.equal(agentHealth({ units: weekly, lastRunAt: null, now }).state, 'none');
  assert.equal(agentHealth({ units: weekly, lastRunAt: new Date(now - 6 * 24 * H).toISOString(), now }).state, 'ok');
  assert.equal(agentHealth({ units: weekly, lastRunAt: new Date(now - 11 * 24 * H).toISOString(), now }).state, 'overdue');
});

check('health: the tightest enabled schedule decides; an unreadable one is not called late', () => {
  const now = new Date(2026, 9, 4, 15, 0).getTime();
  const units = [{ enabled: true, schedule: 'Sun *-*-* 13:00:00' }, { enabled: true, schedule: '*-*-* 17:30:00' },
    { enabled: false, schedule: '*-*-* 07..21:00:00' }];
  assert.equal(agentHealth({ units, lastRunAt: new Date(now - 30 * H).toISOString(), now }).state, 'ok', '24h × 1.5 + 2h allows 38h');
  assert.equal(agentHealth({ units, lastRunAt: new Date(now - 40 * H).toISOString(), now }).state, 'overdue');
  assert.equal(agentHealth({ units: [{ enabled: true, schedule: 'odd' }], lastRunAt: '2020-01-01T00:00:00Z', now }).state, 'ok');
});

console.log(`\nall ${n} checks passed`);
