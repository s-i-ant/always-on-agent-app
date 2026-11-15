/**
 * The models this Claude Code install will accept, discovered rather than
 * hardcoded.
 *
 * There is no queryable catalogue: the CLI binary is packed, `system/init`
 * reports only the current model, and there is no `models` subcommand. But
 * `/model` answers in headless mode with the authoritative alias list, e.g.
 *
 *   Usage: /model <name>. Available: sonnet, opus, haiku, fable, best,
 *   sonnet[1m], opus[1m], fable[1m], opusplan, default, or a full model ID.
 *
 * Parsing that is what lets a newly released model appear in the picker without
 * anyone editing a list — which is the whole point, since the `opus` alias
 * silently moved from claude-opus-5 to claude-opus-5-5 mid-project.
 *
 * Exact versions come from observation, not probing: running every alias once
 * to learn its id would cost a real call per model on every cold start.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import readline from 'node:readline';
import { createReadStream } from 'node:fs';
import path from 'node:path';

import { CLAUDE_BIN, WORKSPACE_DIR, SESSION_DIR } from '../config.js';

const DISCOVER_TIMEOUT_MS = 60_000;
const CACHE_MS = 6 * 60 * 60 * 1000;

let cache = null;         // { at, aliases }

/** Families in capability order, used to sort and to describe. */
const FAMILY_ORDER = ['fable', 'opus', 'sonnet', 'haiku'];

const ALIAS_NOTES = {
  best: 'Whatever Claude Code currently considers strongest.',
  default: 'Follows your Claude Code setting.',
  opusplan: 'Opus for planning, a cheaper model for the rest.',
  fable: 'Most capable — hardest reasoning and long agentic work.',
  opus: 'Very capable, quicker than Fable.',
  sonnet: 'Balanced capability and speed.',
  haiku: 'Fastest. Cannot switch into auto mode mid-chat.',
};

/**
 * Ask the CLI which aliases it accepts.
 *
 * `/model` with no argument prints usage rather than changing anything, so this
 * is a read. It still spins up Claude Code, hence the cache.
 */
function askModelCommand() {
  return new Promise((resolve) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key];
    }
    const child = execFile(
      CLAUDE_BIN,
      // No transcript: since slash commands show their output in the chat
      // list, a saved probe appeared there as an empty "Untitled chat".
      ['-p', '--model', 'haiku', '--no-session-persistence'],
      { cwd: WORKSPACE_DIR, env, timeout: DISCOVER_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(String(stdout || '')),
    );
    child.stdin.end('/model');
  });
}

/** Pull the alias list out of the usage line. */
export function parseAliases(text) {
  const m = String(text).match(/Available:\s*([^\n.]+)/i);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !/^or\b/i.test(s) && !/full model id/i.test(s))
    .map((s) => s.replace(/^or\s+/i, '').trim())
    .filter(Boolean);
}

/**
 * Is `a` a later version of the same family than `b`?
 *
 * Highest version wins, NOT most recent record. Two versions of one alias are
 * genuinely in concurrent use while a long chat outlives a CLI update: this
 * project's session keeps emitting `claude-opus-5` records with the newest
 * timestamps of anything on disk, while freshly started sessions already get
 * `claude-opus-5-5`. Recency reports the superseded version for as long as the
 * old chat stays open. An alias only ever moves forward, so the highest version
 * observed is the current resolution.
 */
export function isNewerVersion(a, b) {
  const parts = (id) => String(id)
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')          // drop a dated snapshot suffix
    .split('-')
    .slice(1)                        // drop the family word
    .map(Number)
    .filter(Number.isFinite);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * Latest full model id seen per family, from recent transcripts.
 *
 * Free, and accurate for anything actually used. A family never run simply has
 * no resolved version yet, which the UI shows as the bare alias rather than a
 * guess.
 */
export async function observedVersions(limit = 40) {
  const byFamily = new Map();
  let files;
  try {
    files = await fs.readdir(SESSION_DIR);
  } catch {
    return byFamily;
  }
  const recent = [];
  for (const name of files) {
    if (!name.endsWith('.jsonl')) continue;
    try {
      const stat = await fs.stat(path.join(SESSION_DIR, name));
      recent.push({ name, mtime: stat.mtimeMs });
    } catch { /* vanished */ }
  }
  recent.sort((a, b) => b.mtime - a.mtime);

  for (const { name } of recent.slice(0, limit)) {
    const latestInFile = new Map();   // family -> { id, ts }
    const rl = readline.createInterface({
      input: createReadStream(path.join(SESSION_DIR, name), { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.includes('"model"')) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type !== 'assistant') continue;
      const id = rec.message?.model;
      if (typeof id !== 'string' || !id.startsWith('claude-')) continue;
      const family = FAMILY_ORDER.find((f) => id.includes(f));
      if (!family) continue;
      const prev = latestInFile.get(family);
      if (!prev || isNewerVersion(id, prev)) latestInFile.set(family, id);
    }
    rl.close();

    for (const [family, id] of latestInFile) {
      const best = byFamily.get(family);
      if (!best || isNewerVersion(id, best)) byFamily.set(family, id);
    }
  }
  return byFamily;
}

/** "claude-opus-5-5" -> "Opus 5.5". Mirrors the client-side helper. */
export function prettyModel(id) {
  if (!id) return null;
  const bare = String(id).replace(/^claude-/, '').replace(/-\d{8}$/, '');
  const parts = bare.split('-');
  const family = parts.shift();
  const version = parts.join('.');
  if (!family) return id;
  const name = family[0].toUpperCase() + family.slice(1);
  return version ? `${name} ${version}` : name;
}

export async function listModels({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.aliases;

  const aliases = parseAliases(await askModelCommand());
  const versions = await observedVersions();

  const rows = aliases.map((alias) => {
    // `opus[1m]` is the same model with the 1M window forced on.
    const base = alias.replace(/\[1m\]$/, '');
    const wide = alias !== base;
    const family = FAMILY_ORDER.find((f) => base === f) ?? null;
    const id = family ? versions.get(family) ?? null : null;
    return {
      value: alias,
      label: wide ? `${base[0].toUpperCase()}${base.slice(1)} 1M` : base[0].toUpperCase() + base.slice(1),
      id,
      version: prettyModel(id),
      // Only described where the meaning is actually known; `best` and
      // `opusplan` are named from the alias, not from verified behaviour.
      desc: ALIAS_NOTES[base] ?? '',
      wide,
      family,
    };
  });

  // Capability order, with the non-family aliases after the concrete ones.
  rows.sort((a, b) => {
    const ai = a.family ? FAMILY_ORDER.indexOf(a.family) : 99;
    const bi = b.family ? FAMILY_ORDER.indexOf(b.family) : 99;
    return ai - bi || Number(a.wide) - Number(b.wide) || a.value.localeCompare(b.value);
  });

  cache = { at: Date.now(), aliases: rows };
  return rows;
}
