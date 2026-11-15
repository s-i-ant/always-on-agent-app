/**
 * Installation health, via `claude doctor`.
 *
 * `/doctor` itself is unavailable here: the CLI reports it as one of only two
 * `terminal_slash_commands`, so it refuses to run outside a TTY. The standalone
 * `claude doctor` subcommand has no such restriction and reads settings without
 * a trust prompt, which is what makes this panel possible at all.
 */

import { execFile } from 'node:child_process';
import { CLAUDE_BIN, WORKSPACE_DIR } from '../config.js';

const TIMEOUT_MS = 30000;

/** Strip ANSI colour so the output is safe to render as plain text. */
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

export function runDoctor() {
  return new Promise((resolve) => {
    // The child env is stripped the same way runs.js does it: a server started
    // from inside a Claude Code session would otherwise confuse its own child.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key];
    }

    execFile(
      CLAUDE_BIN,
      ['doctor'],
      { cwd: WORKSPACE_DIR, env, timeout: TIMEOUT_MS },
      (err, stdout, stderr) => {
        const text = String(stdout || stderr || '').replace(ANSI_RE, '').trim();
        if (err && !text) {
          resolve({ ok: false, error: err.message, lines: [], warnings: [] });
          return;
        }
        const lines = text.split('\n').map((l) => l.trimEnd());
        // Warnings are the actionable part; surface them separately so they
        // don't get lost below the version banner.
        const warnings = lines.filter((l) => /^\s*-\s/.test(l) || /^\s*Fix:/.test(l));
        resolve({ ok: true, lines, warnings, checkedAt: new Date().toISOString() });
      },
    );
  });
}
