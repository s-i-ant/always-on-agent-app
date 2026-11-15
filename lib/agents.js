import fs from 'node:fs/promises';
import path from 'node:path';

import { AGENTS, SYSTEMD_USER_DIR } from '../config.js';
import { listSessions } from './sessions.js';
import { longestGapMs, nextOccurrence } from '../public/schedule.js';

/**
 * Read-only view of the scheduled agents: their systemd timers, whether each
 * unit is enabled, and where their prompts live.
 *
 * Deliberately read-only. Changing a schedule means writing a unit file and
 * reloading the user systemd bus, which this server cannot reach — it runs as a
 * system service with no user session bus (`systemctl --user` fails with
 * "Failed to connect to bus"). Editing prompts already works through the
 * existing workspace file browser, since they are ordinary files.
 */

/** Pull the human-facing bits out of a .timer unit. */
function parseTimer(text) {
  const calendars = [...text.matchAll(/^OnCalendar=(.+)$/gm)].map((m) => m[1].trim());
  const desc = text.match(/^Description=(.+)$/m)?.[1]?.trim() ?? null;
  const persistent = /^Persistent=true$/m.test(text);
  return { calendars, description: desc, persistent };
}

// Where systemd records "this unit is enabled", by symlinking it here.
// Scheduled units are enabled via their .timer in timers.target.wants; a
// long-running listener has no timer at all and is enabled via its .service
// in one of these, depending on its own [Install] WantedBy=.
const SERVICE_WANTS_DIRS = ['default.target.wants', 'multi-user.target.wants'];

async function isEnabled(dir, name) {
  try {
    const wants = await fs.readdir(path.join(SYSTEMD_USER_DIR, dir));
    return wants.includes(name);
  } catch {
    return null;
  }
}

async function unitInfo(unit) {
  const timerPath = path.join(SYSTEMD_USER_DIR, `${unit}.timer`);
  const servicePath = path.join(SYSTEMD_USER_DIR, `${unit}.service`);

  const info = { unit, schedule: null, description: null, persistent: false, enabled: null, exec: null };
  let hasTimer = false;

  try {
    const timer = await fs.readFile(timerPath, 'utf8');
    const parsed = parseTimer(timer);
    info.schedule = parsed.calendars.join(', ') || null;
    info.description = parsed.description;
    info.persistent = parsed.persistent;
    hasTimer = true;
  } catch {
    // A listener has a .service but no .timer; that is normal.
  }

  try {
    const service = await fs.readFile(servicePath, 'utf8');
    info.description = info.description ?? service.match(/^Description=(.+)$/m)?.[1]?.trim() ?? null;
    info.exec = service.match(/^ExecStart=(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    return null;   // neither unit exists: not a real agent unit
  }

  /*
   * Checking only timers.target.wants for every unit meant a listener — which
   * has no timer — could never show enabled regardless of its real state: it
   * was reporting "disabled" unconditionally, not reading anything. Scheduled
   * units check their .timer there; service-only units check their .service
   * across the plausible WantedBy= targets instead.
   */
  if (hasTimer) {
    info.enabled = await isEnabled('timers.target.wants', `${unit}.timer`);
  } else {
    for (const dir of SERVICE_WANTS_DIRS) {
      const found = await isEnabled(dir, `${unit}.service`);
      if (found) { info.enabled = true; break; }
      if (found === false) info.enabled = false;   // seen the dir, just not listed there
    }
  }

  return info;
}

/*
 * Health (v72), from what this server can see: whether its units are enabled,
 * when it last ran, and how long its schedule allows between runs. It cannot
 * see a run *fail* — transcripts never record the exit result — so there is no
 * "failed" state; a run that stopped happening shows as overdue.
 */
const GRACE_MS = 2 * 3600 * 1000;

export function agentHealth({ units = [], elsewhere = null, lastRunAt = null, now = Date.now() }) {
  const on = units.filter((u) => u.enabled);
  if (!on.length) {
    return elsewhere
      ? { state: 'moved', label: 'Moved', detail: `Not scheduled on this server; runs on ${elsewhere}.` }
      : { state: 'paused', label: 'Paused', detail: 'Its schedules are turned off on this server.' };
  }
  if (!lastRunAt) return { state: 'none', label: 'No runs yet', detail: 'Scheduled, but no run has been recorded yet.' };
  const gaps = on.map((u) => longestGapMs(u.schedule)).filter(Boolean);
  if (!gaps.length) return { state: 'ok', label: 'Running', detail: 'Scheduled; its timing could not be read, so lateness is not checked.' };
  const allowed = Math.min(...gaps) * 1.5 + GRACE_MS;
  const late = now - new Date(lastRunAt).getTime() > allowed;
  return late
    ? { state: 'overdue', label: 'Overdue', detail: 'Enabled, but it has not run when its schedule says it should have.' }
    : { state: 'ok', label: 'Healthy', detail: 'Running on schedule.' };
}

export async function listAgents() {
  const out = [];
  const runsBy = new Map();
  for (const s of await listSessions()) {
    if (!s.agent) continue;
    if (!runsBy.has(s.agent)) runsBy.set(s.agent, []);
    runsBy.get(s.agent).push(s);   // newest first, as listed
  }
  const now = Date.now();
  for (const agent of AGENTS) {
    const units = [];
    for (const unit of agent.units ?? []) {
      const info = await unitInfo(unit);
      if (info) units.push(info);
    }
    let listener = null;
    if (agent.listener) listener = await unitInfo(agent.listener);

    for (const u of units) u.next = u.enabled ? nextOccurrence(u.schedule)?.toISOString() ?? null : null;
    const runs = runsBy.get(agent.name) ?? [];
    const last = runs[0] ?? null;
    const week = now - 7 * 86400000;
    out.push({
      name: agent.name,
      units,
      listener,
      prompts: agent.prompts ?? [],
      elsewhere: agent.elsewhere ?? null,
      health: agentHealth({ units, elsewhere: agent.elsewhere, lastRunAt: last?.lastModified, now }),
      lastRun: last ? { id: last.id, at: last.lastModified, lastLine: last.lastLine ?? null } : null,
      nextRun: units.map((u) => u.next).filter(Boolean).sort()[0] ?? null,
      runsTotal: runs.length,
      runsWeek: runs.filter((r) => new Date(r.lastModified).getTime() > week).length,
    });
  }
  return out;
}
