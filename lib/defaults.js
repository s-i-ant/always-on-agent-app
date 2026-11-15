import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import os from 'node:os';
import path from 'node:path';

import { SESSION_DIR, DEFAULT_PERMISSION_MODE } from '../config.js';

/**
 * Resolve what "Default" actually means for model, effort and permission mode,
 * so the UI can show the real value instead of the unhelpful word "Default".
 *
 * Three different sources, because Claude Code resolves each differently:
 *  - effort comes from ~/.claude/settings.json `effortLevel`
 *  - permission mode is whatever *this app* passes via --permission-mode, which
 *    overrides the settings.json `permissions.defaultMode`
 *  - model isn't in settings.json at all, so it's observed from the most recent
 *    transcript rather than guessed
 */

const SETTINGS_FILE = path.join(os.homedir(), '.claude', 'settings.json');

async function readSettings() {
  try {
    return JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/** The model Claude Code actually used most recently, read from a transcript. */
async function observedModel() {
  let entries;
  try {
    entries = await fs.readdir(SESSION_DIR);
  } catch {
    return null;
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    try {
      const stat = await fs.stat(path.join(SESSION_DIR, entry));
      files.push({ file: path.join(SESSION_DIR, entry), mtime: stat.mtimeMs });
    } catch { /* skip */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  // Only the few newest transcripts: an older one may predate a model change.
  for (const { file } of files.slice(0, 5)) {
    let found = null;
    try {
      const rl = readline.createInterface({
        input: createReadStream(file, { encoding: 'utf8' }),
        crlfDelay: Infinity,
      });
      for await (const line of rl) {
        if (!line.includes('"model"')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.type === 'assistant' && rec.message?.model) found = rec.message.model;
      }
      rl.close();
    } catch { /* skip */ }
    if (found) return found;
  }
  return null;
}

/** "claude-opus-5" -> "Opus 5"; "claude-haiku-4-5-20251001" -> "Haiku 4.5" */
export function prettyModel(id) {
  if (!id) return null;
  const m = id.replace(/^claude-/, '').replace(/-\d{8}$/, '');
  const parts = m.split('-');
  const family = parts.shift();
  const version = parts.join('.');
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return version ? `${name} ${version}` : name;
}

export async function resolveDefaults() {
  const settings = await readSettings();
  const model = await observedModel();
  return {
    model: {
      value: null,                       // no explicit setting: Claude Code decides
      resolved: prettyModel(model),
      source: model ? 'last run' : 'unknown',
    },
    effort: {
      value: settings.effortLevel ?? null,
      resolved: settings.effortLevel ?? 'Claude Code default',
      source: settings.effortLevel ? '~/.claude/settings.json' : 'unset',
    },
    permissionMode: {
      value: DEFAULT_PERMISSION_MODE,
      resolved: DEFAULT_PERMISSION_MODE,
      source: 'this app',
    },
  };
}
