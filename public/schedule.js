/**
 * Human-readable rendering of the systemd `OnCalendar=` expressions used by
 * the workspace's scheduled agents. Not a general OnCalendar parser — it covers
 * the patterns these agents actually use (a plain time, an hour range, and an
 * optional weekday or weekday range) and falls back to the raw string for
 * anything else, so an unfamiliar schedule is still visible rather than
 * silently wrong.
 */

const DOW_NAMES = {
  Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday',
  Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday',
};

function friendlyHour(h, min) {
  const n = Number(h);
  if (!Number.isFinite(n)) return h;
  const period = n < 12 ? 'AM' : 'PM';
  const h12 = n % 12 === 0 ? 12 : n % 12;
  // The minute belongs before AM/PM, not appended after it — "9:30 AM", not
  // "9 AM:30".
  return min ? `${h12}:${min} ${period}` : `${h12} ${period}`;
}

function friendlyDow(spec) {
  if (!spec) return null;
  if (spec.includes('..')) {
    const [a, b] = spec.split('..');
    return `${DOW_NAMES[a] ?? a}–${DOW_NAMES[b] ?? b}`;
  }
  if (spec.includes(',')) {
    return spec.split(',').map((d) => DOW_NAMES[d] ?? d).join(', ');
  }
  return DOW_NAMES[spec] ?? spec;
}

/** Returns `{ text, hourly }`, or null if `spec` isn't a time this can parse. */
function friendlyTime(spec) {
  const m = spec.match(/^(\d{1,2}|\*)(?:\.\.(\d{1,2}))?:(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, h1, h2, min] = m;

  if (h1 === '*') return { text: 'every hour', hourly: true };
  if (h2) return { text: `${friendlyHour(h1)} – ${friendlyHour(h2)}`, hourly: true };
  return { text: friendlyHour(h1, min !== '00' ? min : null), hourly: false };
}

export function friendlySchedule(calendar) {
  if (!calendar) return null;
  const parts = calendar.trim().split(/\s+/);
  let dow = null;
  let time;

  if (parts.length === 3) [dow, , time] = parts;
  else if (parts.length === 2) [, time] = parts;
  else return calendar;   // unrecognised shape: show it verbatim rather than mangle it

  const parsedTime = friendlyTime(time);
  if (!parsedTime) return calendar;   // time part didn't parse either — same rule
  const { text: timeText, hourly } = parsedTime;
  const dowText = friendlyDow(dow);

  if (hourly) return `Hourly, ${timeText}, ${dowText ?? 'daily'}`;
  return dowText ? `${dowText}, ${timeText}` : `${timeText}, daily`;
}

/* ---------------- when it runs (v72) ---------------- */

const DOW_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function dowSet(spec) {
  if (!spec) return null;   // every day
  const out = new Set();
  for (const part of spec.split(',')) {
    if (part.includes('..')) {
      const [a, b] = part.split('..').map((d) => DOW_INDEX[d]);
      if (a === undefined || b === undefined) return undefined;
      for (let i = a; ; i = (i + 1) % 7) { out.add(i); if (i === b) break; }
    } else if (DOW_INDEX[part] !== undefined) out.add(DOW_INDEX[part]);
    else return undefined;
  }
  return out;
}

/**
 * The same shapes friendlySchedule reads, as numbers: `{ days, hours, minute }`
 * (`days` null = every day). Null for anything else, so callers say "unknown"
 * rather than guess.
 */
export function parseCalendar(calendar) {
  if (!calendar) return null;
  const parts = calendar.trim().split(/\s+/);
  let dow = null;
  let date;
  let time;
  if (parts.length === 3) [dow, date, time] = parts;
  else if (parts.length === 2) [date, time] = parts;
  else return null;
  if (date !== '*-*-*') return null;
  const days = dowSet(dow);
  if (days === undefined) return null;
  const m = time.match(/^(\d{1,2}|\*)(?:\.\.(\d{1,2}))?:(\d{2})(?::\d{2})?$/);
  if (!m) return null;
  const [, h1, h2, min] = m;
  let hours;
  if (h1 === '*') hours = Array.from({ length: 24 }, (_, i) => i);
  else if (h2) hours = Array.from({ length: Number(h2) - Number(h1) + 1 }, (_, i) => Number(h1) + i);
  else hours = [Number(h1)];
  return { days, hours, minute: Number(min) };
}

/** Every run time from `from` for `spanDays` days, in the runtime's local time. */
function occurrences(p, from, spanDays) {
  const out = [];
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  for (let d = 0; d <= spanDays; d += 1) {
    if (!p.days || p.days.has(day.getDay())) {
      for (const h of p.hours) {
        const t = new Date(day);
        t.setHours(h, p.minute, 0, 0);
        out.push(t);
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return out;
}

/** The next run after `from`, or null if the schedule can't be read. */
export function nextOccurrence(calendar, from = new Date()) {
  const p = parseCalendar(calendar);
  if (!p) return null;
  return occurrences(p, from, 8).find((t) => t > from) ?? null;
}

/**
 * The longest wait between two runs, in ms: what "on time" allows. An hourly
 * 7 AM – 9 PM schedule waits 10 hours overnight, a Sunday-only one a week.
 */
export function longestGapMs(calendar) {
  const p = parseCalendar(calendar);
  if (!p) return null;
  const ts = occurrences(p, new Date(2026, 0, 5), 15).map((t) => t.getTime());   // a Monday
  let gap = 0;
  for (let i = 1; i < ts.length; i += 1) gap = Math.max(gap, ts[i] - ts[i - 1]);
  return gap || null;
}
