/**
 * Live Claude Code sessions on this machine.
 *
 * `claude agents --json` reports every session currently running under this
 * user — the terminal sessions in tmux, the scheduled agent runs, and this
 * app's own. It is the only surface that shows what is happening *right now*;
 * the session list on the chats screen shows only what has already been
 * written to disk.
 *
 * Scheduled jobs (the Cron* tools) are deliberately not read here: they have no
 * CLI subcommand, so listing them would mean paying for a model turn on every
 * refresh. Ask in chat instead — the tools are allowlisted.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { CLAUDE_BIN, WORKSPACE_DIR } from '../config.js';

const TIMEOUT_MS = 15000;

/** PIDs of `claude` processes this server spawned, read from /proc. */
async function ownChildPids() {
  const mine = new Set();
  try {
    const names = await fs.readdir('/proc');
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = await fs.readFile(`/proc/${name}/stat`, 'utf8');
        // Field 4 is ppid, but comm (field 2) can contain spaces — split on
        // the last ')' to skip it safely.
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        if (ppid === process.pid) mine.add(Number(name));
      } catch {
        // Process exited between readdir and read; nothing to do.
      }
    }
  } catch {
    // No /proc (non-Linux). The filter simply does nothing.
  }
  return mine;
}

export function listLiveSessions() {
  return ownChildPids().then((ownPids) => new Promise((resolve) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key];
    }

    execFile(
      CLAUDE_BIN,
      ['agents', '--json'],
      { cwd: WORKSPACE_DIR, env, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) {
          resolve({ ok: false, error: err.message, sessions: [] });
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(String(stdout));
        } catch {
          resolve({ ok: false, error: 'Unreadable output from `claude agents`.', sessions: [] });
          return;
        }
        const sessions = (Array.isArray(parsed) ? parsed : [])
          .map((s) => ({
            pid: s.pid ?? null,
            name: s.name ?? null,
            kind: s.kind ?? null,
            /*
             * Report what the CLI reported. Defaulting a missing status to
             * 'running' invented a fact: every session showed an active dot,
             * including ones that were merely open and doing nothing.
             */
            status: typeof s.status === 'string' ? s.status : 'open',
            sessionId: s.sessionId ?? null,
            cwd: s.cwd ?? null,
            startedAt: s.startedAt ?? null,
          }))
          /*
           * Drop this app's own conversations. Every open chat is a child
           * process of this server, so listing them filled the panel with the
           * app watching itself — not the agents the panel is for.
           */
          .filter((s) => !ownPids.has(s.pid));

        resolve({ ok: true, sessions, checkedAt: new Date().toISOString() });
      },
    );
  }));
}
