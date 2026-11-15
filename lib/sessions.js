import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';

import { renameSession } from '@anthropic-ai/claude-agent-sdk';

import {
  SESSION_DIR, DATA_DIR, SESSION_NAMES_FILE, AGENTS, WORKSPACE_DIR, UPLOAD_SUBDIR,
} from '../config.js';
import { bumpRev } from './uistate.js';
import { maybeAutoTitle } from './titles.js';
import { listSummaries, refreshClaudePlan, listIdFor, isListId } from './todos.js';
// The client's folder inference, shared: pure, no DOM. The chat list shows each
// chat's folder (v69), and Projects (v70) match chats to project folders by it.
import { inferFolder, folderMatchers } from '../public/folder.js';
import { projectSettings } from './settings.js';

/*
 * Rebuilt when the Projects folders change (Settings): which top folders count
 * as project areas decides how a path becomes a folder key. `sig` goes into
 * the summary cache key, so cached folders are re-inferred after a switch.
 */
let folderM = { sig: null, m: null };
function folderMatchersNow() {
  const p = projectSettings();
  const areas = p.enabled ? [p.dir, p.archiveDir] : [];
  const sig = areas.join('\0');
  if (folderM.sig !== sig) folderM = { sig, m: folderMatchers(WORKSPACE_DIR, { areas, skip: [UPLOAD_SUBDIR] }) };
  return folderM;
}

/**
 * Detected agent names come from prompt headings, which don't always match the
 * name we call the agent (an agent registered as "Reporter" may head its prompt
 * "Report Agent"). Normalise so
 * one agent is one entry in the UI.
 */
const AGENT_ALIASES = new Map(
  AGENTS.flatMap((a) => [[a.name.toLowerCase(), a.name],
    ...(a.aliases ?? []).map((alias) => [alias.toLowerCase(), a.name])]),
);

function canonicalAgent(name) {
  if (!name) return null;
  return AGENT_ALIASES.get(name.trim().toLowerCase()) ?? name.trim();
}

/**
 * User-assigned chat names, stored in our own sidecar file, and optionally
 * mirrored into Claude Code's own title record so the terminal `/resume`
 * picker shows the same name.
 */
let metaCache = null;

/**
 * A project id is a folder name in the projects folder (lib/projects.js).
 * Spaces are allowed (folder names have them); separators and dot-names are not.
 */
export function isValidProjectId(id) {
  return typeof id === 'string' && /^[^/\\\0]{1,120}$/.test(id) && !id.startsWith('.') && id.trim() === id;
}

/**
 * Sidecar shape is `{ id: { name, group, archived, pinned, project, part, side, prevSession, loose } }`.
 * The original format was a flat `{ id: "name" }`, so entries are normalised on
 * read — an old file keeps working and is rewritten on the next change.
 */
function normaliseEntry(value) {
  if (typeof value === 'string') return { name: value };
  if (value && typeof value === 'object') return value;
  return {};
}

async function loadMeta() {
  if (metaCache) return metaCache;
  try {
    const raw = JSON.parse(await fs.readFile(SESSION_NAMES_FILE, 'utf8'));
    metaCache = Object.fromEntries(
      Object.entries(raw).map(([id, v]) => [id, normaliseEntry(v)]),
    );
  } catch {
    metaCache = {};
  }
  return metaCache;
}

async function saveMeta(meta) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SESSION_NAMES_FILE, JSON.stringify(meta, null, 2));
}

/**
 * Mirror an app rename into Claude Code, so `claude --resume` shows the same
 * name.
 *
 * Uses the Agent SDK's documented `renameSession()`, which appends the same
 * `custom-title` record as the terminal's `/rename`. A custom title outranks
 * the auto-generated `ai-title`, which Claude Code appends on every turn —
 * which is why an earlier approach, appending an `ai-title` by hand, was
 * superseded by Claude Code's own record at the very next turn.
 *
 * Clearing a name: the SDK has no "remove custom title", and rejects an empty
 * one. So a cleared name is written as the title the app now shows — the
 * generated `autoTitle` (lib/titles.js), else `deriveTitle`. The terminal then
 * shows that, pinned: later auto-titles won't replace it there. A new
 * `autoTitle` is mirrored the same way while the chat has no custom name.
 *
 * The sidecar stays the app's source of truth; a failure here (no transcript
 * yet, SDK error) is logged and never blocks the rename.
 */
async function syncNameToClaudeCode(id, name) {
  try {
    let title = name;
    if (!title) {
      const parsed = await parseTranscript(fileFor(id), id);
      title = deriveTitle(parsed);
    }
    await renameSession(id, title, { dir: WORKSPACE_DIR });
  } catch (err) {
    console.warn(`[aaa] could not sync chat name to Claude Code for ${id}: ${err.message}`);
  }
}

/** Every sidecar entry (a copy), for lib/todos.js: which chats share a steps list. */
export async function allSessionMeta() {
  const meta = await loadMeta();
  return Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, { ...v }]));
}

/** One chat's sidecar entry, or null. */
export async function getSessionMeta(id) {
  if (!isValidId(id)) return null;
  const meta = await loadMeta();
  return meta[id] ? { ...meta[id] } : null;
}

export async function setSessionName(id, name) {
  return setSessionMeta(id, { name });
}

/**
 * The `project` / `prevSession` part of a metadata patch, applied to `entry`.
 * Pure (reads `meta` for the other chats' part numbers), so it is testable.
 */
export function applyProjectPatch(entry, patch, meta, id) {
  if ('project' in patch) {
    const pid = patch.project;
    if (!pid) {
      for (const k of ['project', 'part', 'side', 'prevSession']) delete entry[k];
    } else if (isValidProjectId(pid) && entry.project !== pid) {
      const side = Boolean(patch.side);
      const top = Math.max(0, ...Object.entries(meta)
        .filter(([k, e]) => k !== id && e.project === pid && !e.side && Number.isFinite(e.part))
        .map(([, e]) => e.part));
      entry.project = pid;
      entry.part = side ? Math.max(1, top) : top + 1;
      if (side) entry.side = true;
      else delete entry.side;
      delete entry.prevSession;
      delete entry.loose;
    }
  }
  /*
   * Part <-> side chat within the same project (v72). A part made a side chat
   * sits beside the part before it (it was a tangent of that work); a side
   * chat made a part joins the end of the chain, where Move up / down place it.
   */
  if ('side' in patch && entry.project && !('project' in patch && patch.project !== entry.project)) {
    const side = Boolean(patch.side);
    if (side && !entry.side) {
      entry.side = true;
      entry.part = Math.max(1, (entry.part ?? 1) - 1);
    }
    else if (!side && entry.side) {
      delete entry.side;
      entry.part = Math.max(0, ...Object.entries(meta)
        .filter(([k, e]) => k !== id && e.project === entry.project && !e.side && Number.isFinite(e.part))
        .map(([, e]) => e.part)) + 1;
    }
  }
  if ('prevSession' in patch && entry.project) {
    if (isValidId(patch.prevSession) && patch.prevSession !== id) entry.prevSession = patch.prevSession;
    else if (!patch.prevSession) delete entry.prevSession;
  }
  return entry;
}

/**
 * New part numbers for a project, from its parts in chain order (`order[0]`
 * becomes Part 1). Side chats move with the part they sit beside. Parts not in
 * `order` keep their relative order after the listed ones. Pure: returns
 * `{ id: part }` for every chat whose number changes.
 */
export function renumberParts(meta, project, order) {
  const parts = Object.entries(meta).filter(([, e]) => e.project === project && !e.side);
  const listed = order.filter((id) => parts.some(([k]) => k === id));
  const rest = parts.filter(([k]) => !listed.includes(k))
    .sort(([, a], [, b]) => (a.part ?? 0) - (b.part ?? 0)).map(([k]) => k);
  const next = new Map([...listed, ...rest].map((id, i) => [id, i + 1]));
  const byOld = new Map(parts.map(([k, e]) => [e.part, next.get(k)]));
  const out = {};
  for (const [k, e] of Object.entries(meta)) {
    if (e.project !== project) continue;
    const n = e.side ? (byOld.get(e.part) ?? e.part) : next.get(k);
    if (n !== e.part) out[k] = n;
  }
  return out;
}

/** Apply a new chain order to a project in one write. */
export async function reorderProject(project, order) {
  if (!isValidProjectId(project) || !Array.isArray(order) || !order.every(isValidId)) return null;
  const meta = await loadMeta();
  const changes = renumberParts(meta, project, order);
  if (!Object.keys(changes).length) return changes;
  for (const [id, part] of Object.entries(changes)) meta[id] = { ...meta[id], part };
  await saveMeta(meta);
  bumpRev();
  return changes;
}

/**
 * v92: what moving a project's chats from `from` to `to` changes, as
 * `{ id: entry }` for every entry that differs. Pure, for tools/test-projects.js.
 *
 * - Link / rename (`merge` false): chats keep their part numbers.
 * - Merge: the chain is appended after `to`'s newest part, in order; one-off
 *   chats keep sitting beside the same part.
 * - `steps` pointers at the old project's list follow it.
 * - `paths` (`{ from, to }`, rename only): task files saved inside the moved
 *   folder are re-pointed at its new path.
 */
export function relinkChanges(meta, from, to, { merge = false, paths = null } = {}) {
  const top = merge ? Math.max(0, ...Object.values(meta)
    .filter((e) => e.project === to && !e.side && Number.isFinite(e.part)).map((e) => e.part)) : 0;
  const out = {};
  for (const [k, e] of Object.entries(meta)) {
    const next = { ...e };
    if (e.project === from) {
      next.project = to;
      if (Number.isFinite(e.part)) next.part = e.part + top;
    }
    if (next.steps === `project--${from}`) next.steps = `project--${to}`;
    if (paths && typeof e.todoFile === 'string' && e.todoFile.startsWith(`${paths.from}/`)) {
      next.todoFile = paths.to + e.todoFile.slice(paths.from.length);
    }
    if (JSON.stringify(next) !== JSON.stringify(e)) out[k] = next;
  }
  return out;
}

/** v92: move every chat of project `from` to `to` in one write. Returns how many entries changed. */
export async function relinkSessions(from, to, opts) {
  if (!isValidProjectId(from) || !isValidProjectId(to) || from === to) throw new Error('Not a project.');
  const meta = await loadMeta();
  const changes = relinkChanges(meta, from, to, opts);
  if (!Object.keys(changes).length) return 0;
  Object.assign(meta, changes);
  await saveMeta(meta);
  bumpRev();
  return Object.keys(changes).length;
}

/** v92: take every chat out of a project. They go loose, so nothing suggests the project again. */
export async function unlinkSessions(project) {
  if (!isValidProjectId(project)) throw new Error('Not a project.');
  const meta = await loadMeta();
  let n = 0;
  for (const [k, e] of Object.entries(meta)) {
    if (e.project !== project) continue;
    const next = { ...e, loose: true };
    for (const key of ['project', 'part', 'side', 'prevSession']) delete next[key];
    meta[k] = next;
    n += 1;
  }
  if (n) {
    await saveMeta(meta);
    bumpRev();
  }
  return n;
}

/**
 * Update any subset of a chat's metadata. Only the supplied keys change, so a
 * rename never clears an archive flag and vice versa.
 */
export async function setSessionMeta(id, patch) {
  if (!isValidId(id)) return null;
  const meta = await loadMeta();
  const entry = { ...(meta[id] ?? {}) };
  const listed = (e) => JSON.stringify([e.name, e.autoTitle, e.group, !!e.archived, !!e.pinned, e.todoFile,
    e.project, e.part, !!e.side, e.prevSession, !!e.loose]);
  const before = listed(entry);

  if ('name' in patch) {
    const trimmed = String(patch.name ?? '').trim().slice(0, 120);
    if (trimmed) entry.name = trimmed;
    else delete entry.name;            // empty reverts to the derived title
  }
  /*
   * The generated default name (lib/titles.js). Kept apart from `name` so that
   * clearing a custom name falls back to it rather than to the raw first
   * message or a transcript record.
   */
  if ('autoTitle' in patch) {
    const t = String(patch.autoTitle ?? '').trim().slice(0, 120);
    if (t) entry.autoTitle = t;
    else delete entry.autoTitle;
  }
  if ('autoTitleTurns' in patch) {
    const n = Number(patch.autoTitleTurns);
    if (Number.isFinite(n) && n > 0) entry.autoTitleTurns = Math.floor(n);
    else delete entry.autoTitleTurns;
  }
  /*
   * Workspace-relative path of this chat's task file when the user saved it into
   * the workspace. Absent means the default location in TODOS_DIR. Validated by
   * lib/todos.js before it is ever set.
   */
  if ('todoFile' in patch) {
    const f = typeof patch.todoFile === 'string' ? patch.todoFile.trim().slice(0, 400) : '';
    if (f) entry.todoFile = f;
    else delete entry.todoFile;
  }
  /*
   * v76: the steps list this chat inherited (lib/todos.js listIdFor) — set when
   * it was branched or continued from another chat outside a project.
   */
  if ('steps' in patch) {
    if (isListId(patch.steps) && patch.steps !== id) entry.steps = patch.steps;
    else delete entry.steps;
  }
  if ('group' in patch) {
    const g = String(patch.group ?? '').trim().slice(0, 60);
    if (g) entry.group = g;
    else delete entry.group;
  }
  /*
   * Projects (v70). `project` is the folder id; `part` its place in the chain;
   * `side` a tangent kept beside a part rather than in the chain; `prevSession`
   * the chat it was continued from. Joining numbers the chat as the next part
   * (or, for a side chat, beside the latest one); re-sending the same project
   * keeps the number, so the call is safe to repeat from a second device.
   * Clearing the project clears all four. `loose` = "don't suggest a project".
   */
  applyProjectPatch(entry, patch, meta, id);
  if ('loose' in patch) {
    if (patch.loose) entry.loose = true;
    else delete entry.loose;
  }
  /*
   * What the app launched this conversation with. The transcript overrides these
   * once a turn exists, but until then they are the only record — which is what
   * makes a chat read correctly on a second device before its first message.
   */
  for (const key of ['model', 'effort', 'permissionMode']) {
    if (!(key in patch)) continue;
    const v = String(patch[key] ?? '').trim().slice(0, 60);
    if (v) entry[key] = v;
    else delete entry[key];
  }
  /*
   * An explicit choice from the run bar. Kept apart from the launch values
   * above, because those are rewritten on every run and so cannot tell "the
   * user picked this" from "the app happened to start with this".
   * An empty value unpins, returning that setting to its derived default.
   */
  /*
   * Named `chosen`, NOT `pinned`: `pinned` already means "pin this chat to the
   * top of the list" and is a boolean. Reusing it would have been overwritten to
   * `true` two lines below, and every chat with a chosen setting would have
   * jumped to the top of the list.
   */
  if (patch.chosen && typeof patch.chosen === 'object') {
    const picks = { ...(entry.chosen ?? {}) };
    for (const key of ['model', 'effort', 'permissionMode']) {
      if (!(key in patch.chosen)) continue;
      const v = String(patch.chosen[key] ?? '').trim().slice(0, 60);
      if (v) picks[key] = v;
      else delete picks[key];
    }
    if (Object.keys(picks).length) entry.chosen = picks;
    else delete entry.chosen;
  }
  if ('archived' in patch) {
    if (patch.archived) entry.archived = true;
    else delete entry.archived;
  }
  if ('pinned' in patch) {
    if (patch.pinned) entry.pinned = true;
    else delete entry.pinned;
  }

  if (Object.keys(entry).length) meta[id] = entry;
  else delete meta[id];

  await saveMeta(meta);
  summaryCache.delete(id);
  // Only what the chat list shows. runs.js records launch settings on every
  // turn; bumping for those would make every device reload on every message.
  if (listed(entry) !== before) bumpRev();
  // A task file names its chat in its header; keep that current.
  if ('name' in patch || 'autoTitle' in patch) refreshClaudePlan(id).catch(() => {});
  if ('name' in patch) await syncNameToClaudeCode(id, entry.name ?? entry.autoTitle ?? '');
  else if ('autoTitle' in patch && entry.autoTitle && !entry.name) {
    await syncNameToClaudeCode(id, entry.autoTitle);
  }
  return entry;
}

/**
 * Aggregate usage from the transcripts.
 *
 * Counted from `assistant` records, each of which carries `message.usage` for
 * one API request. The terminal `result` record — which has cost — is written
 * to stdout only and never lands in a transcript (verified: zero occurrences
 * across every session), so cost is not available retroactively and is
 * deliberately not estimated from token counts and a hardcoded price table.
 *
 * This does cover terminal sessions as well as app ones, since both write the
 * same transcripts.
 *
 * It is not the same thing as `/usage`: plan-limit percentages come from
 * Anthropic's side, and a run only ever sees the coarse `rate_limit_event`.
 */
export async function usageStats() {
  let entries;
  try {
    entries = await fs.readdir(SESSION_DIR);
  } catch {
    return { days: [], totals: {} };
  }

  const now = Date.now();
  const cutoff = now - 30 * 86400000;
  const byDay = new Map();

  /*
   * Subagent transcripts live one level down, in `<sessionId>/subagents/`, so a
   * flat scan of `*.jsonl` missed every token a subagent spent — around 5% of
   * the last 30 days once Agent calls became common. They are counted here as
   * ordinary assistant requests.
   */
  const files = [];
  for (const entry of entries) {
    if (entry.endsWith('.jsonl')) { files.push(path.join(SESSION_DIR, entry)); continue; }
    if (!isValidId(entry)) continue;
    let inner;
    try {
      inner = await fs.readdir(path.join(SESSION_DIR, entry, 'subagents'));
    } catch {
      continue;   // ordinary session directory with no subagents
    }
    for (const name of inner) {
      if (name.endsWith('.jsonl')) files.push(path.join(SESSION_DIR, entry, 'subagents', name));
    }
  }

  for (const file of files) {
    try {
      const stat = await fs.stat(file);
      if (stat.mtimeMs < cutoff) continue;   // nothing recent in here
    } catch {
      continue;
    }

    const rl = readline.createInterface({
      input: createReadStream(file, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.includes('"usage"')) continue;   // cheap pre-filter
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      // No isSidechain filter here: subagent records are flagged as sidechains
      // and their tokens are real spend, so excluding them was the whole bug.
      if (rec.type !== 'assistant') continue;
      const u = rec.message?.usage;
      if (!u) continue;

      const ts = Date.parse(rec.timestamp ?? '');
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      const day = new Date(ts).toISOString().slice(0, 10);

      const acc = byDay.get(day) ?? { day, requests: 0, input: 0, cached: 0, output: 0 };
      acc.requests += 1;
      // Fresh prompt tokens and cache reads are kept apart: cache reads repeat
      // on every request in a long conversation and dwarf everything else, so
      // folding them into one "input" figure reads as alarmingly large.
      acc.input += u.input_tokens ?? 0;
      acc.cached += (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      acc.output += u.output_tokens ?? 0;
      byDay.set(day, acc);
    }
  }

  const days = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, 30);
  const sum = (list) => list.reduce(
    (a, d) => ({
      requests: a.requests + d.requests,
      input: a.input + d.input,
      cached: a.cached + d.cached,
      output: a.output + d.output,
    }),
    { requests: 0, input: 0, cached: 0, output: 0 },
  );

  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
  return {
    days,
    totals: {
      today: sum(days.filter((d) => d.day === today)),
      week: sum(days.filter((d) => d.day >= weekAgo)),
      month: sum(days),
    },
  };
}

// Wrappers Claude Code injects into transcripts that are noise in a chat UI.
const NOISE_TAGS = [
  'local-command-caveat',
  'local-command-stdout',
  'command-name',
  'command-message',
  'command-args',
  'system-reminder',
];

const NOISE_RE = new RegExp(
  NOISE_TAGS.map((t) => `<${t}>[\\s\\S]*?<\\/${t}>|<${t}\\s*\\/>`).join('|'),
  'g',
);

/** `<command-name>/x</command-name>…<command-args>a</command-args>` -> "/x a", else null. */
function commandTyped(raw) {
  const name = /<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/.exec(raw);
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.trim();
  return args ? `${name[1]} ${args}` : name[1];
}

/** The text a local command printed: its stdout, or its stderr. */
function localCommandOutput(content) {
  if (typeof content !== 'string') return '';
  const m = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(content)
    ?? /<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/.exec(content);
  return (m?.[1] ?? '').trim();
}

export function cleanText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(NOISE_RE, '').trim();
}

function textFromContent(content) {
  if (typeof content === 'string') return cleanText(content);
  if (!Array.isArray(content)) return '';
  return cleanText(
    content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n'),
  );
}

/** Reasoning blocks, so a reloaded chat can still show what the model thought. */
function thinkingFromContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'thinking' && typeof b.thinking === 'string')
    .map((b) => b.thinking)
    .join('\n')
    .trim();
}

function toolsFromContent(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === 'tool_use')
    .map((b) => ({ name: b.name, input: summariseToolInput(b.input) }));
}

// Tool inputs can be large (whole file bodies on a Write). Keep a short label
// for the UI rather than shipping the payload to a phone.
function summariseToolInput(input) {
  if (!input || typeof input !== 'object') return null;
  for (const key of ['file_path', 'path', 'pattern', 'command', 'url', 'query', 'prompt', 'skill']) {
    const value = input[key];
    if (typeof value === 'string' && value) {
      return value.length > 120 ? `${value.slice(0, 117)}...` : value;
    }
  }
  return null;
}

/**
 * Subagent metadata sidecars.
 *
 * Claude Code writes each subagent's transcript to `<sessionId>/subagents/`
 * alongside an `agent-<id>.meta.json` giving its type and description, keyed by
 * the tool_use id of the Agent call. Reading those is what lets a reloaded chat
 * label a card "Explore" rather than just "subagent".
 */
async function loadAgentMeta(sessionId) {
  const byToolUse = new Map();
  // The session list never renders cards, so it passes no id and skips the
  // extra directory read for every transcript on disk.
  if (!sessionId) return byToolUse;
  const dir = path.join(SESSION_DIR, sessionId, 'subagents');
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return byToolUse;   // no subagents in this session
  }
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue;
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
      if (meta?.toolUseId) byToolUse.set(meta.toolUseId, meta);
    } catch {
      // A half-written sidecar shouldn't lose the whole transcript.
    }
  }
  return byToolUse;
}

const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** Cards for every Agent call in one assistant message. */
function agentSpawns(content, agentMeta) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (b?.type !== 'tool_use' || !AGENT_TOOLS.has(b.name)) continue;
    const meta = agentMeta.get(b.id) ?? {};
    out.push({
      id: b.id ?? null,
      type: meta.agentType ?? b.input?.subagent_type ?? 'subagent',
      description: meta.description ?? b.input?.description ?? '',
      prompt: typeof b.input?.prompt === 'string' ? b.input.prompt.slice(0, 2000) : '',
      status: 'completed',
      tools: [],
      text: '',
      tokens: 0,
      toolUses: 0,
      durationMs: 0,
    });
  }
  return out;
}

const TASK_NOTE_RE = /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/;
const field = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : '';
};

/** Recognise the synthetic subagent-result turn and pull out its payload. */
function parseTaskNotification(raw) {
  if (typeof raw !== 'string' || !TASK_NOTE_RE.test(raw)) return null;
  const num = (tag) => Number(field(raw, tag)) || 0;
  return {
    toolUseId: field(raw, 'tool-use-id'),
    status: field(raw, 'status') || 'completed',
    text: field(raw, 'result') || field(raw, 'summary'),
    tokens: num('subagent_tokens'),
    toolUses: num('tool_uses'),
    durationMs: num('duration_ms'),
  };
}

/** Fold a subagent result back into the card on the message that spawned it. */
function attachAgentResult(messages, agentMeta, note) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const card = messages[i].agents?.find((a) => a.id === note.toolUseId);
    if (!card) continue;
    card.status = note.status;
    card.text = note.text;
    card.tokens = note.tokens;
    card.toolUses = note.toolUses;
    card.durationMs = note.durationMs;
    return;
  }
}

/** Raw joined text, before noise-tag stripping, for structural detection. */
function rawTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

const SKILL_HEADER = /^Base directory for this skill:\s*(\S+)[^\n]*\n?/;

/**
 * Classify an `isMeta` user record, measured across 300 transcripts:
 * skill and command bodies, messages from other Claude sessions, automatic
 * continuations, CLI caveats, and size notes for attached images. Returns
 * null for pure noise; everything else becomes a collapsed note so it stays
 * inspectable without being attributed to the user.
 */
function metaNote(raw, rec, skillCalls) {
  const src = typeof raw === 'string' ? raw.trim() : '';
  if (!src) return null;
  // The image itself is in the user's real message; this is only its size.
  if (/^\[Image: original \d+x\d+/.test(src)) return null;

  const header = src.match(SKILL_HEADER);
  const invokedAs = rec.sourceToolUseID ? skillCalls.get(rec.sourceToolUseID) : null;
  if (header || invokedAs) {
    const name = invokedAs ?? header[1].split('/').filter(Boolean).pop() ?? 'skill';
    return { kind: 'skill', name, text: cleanText(header ? src.slice(header[0].length) : src) };
  }

  const text = cleanText(src);
  if (!text) return null;   // e.g. a caveat, which is nothing but a noise tag
  if (text.startsWith('Another Claude session sent a message')) {
    return { kind: 'session', name: 'Message from another Claude session', text };
  }
  const first = text.split('\n')[0].replace(/^#+\s*/, '');
  return { kind: 'system', name: first.length > 80 ? `${first.slice(0, 77)}…` : first, text };
}

function isToolResultOnly(content) {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((b) => b && (b.type === 'tool_result' || b.type === 'image'))
  );
}

/**
 * Parse one session transcript.
 *
 * Records are heterogeneous — `mode`, `permission-mode`, `file-history-snapshot`
 * and `summary` all share the file with real turns — so everything is filtered
 * by `type` rather than assuming one record per message.
 */
/*
 * A scheduled agent run opens with `# <Name> — Core Prompt`, because every
 * agent composes its prompt from a shared core file. Detecting on that pattern
 * classifies unlisted agents too, and yields the agent's name for grouping —
 * no per-agent hardcoding, and no change needed to the agent scripts.
 */
const AGENT_RE = /^#\s*(.+?)\s*[—-]\s*Core Prompt/;

/** Explicit opening-text prefixes for agents that don't use a core-prompt heading. */
const AGENT_PREFIXES = AGENTS.flatMap(
  (a) => (a.detect ?? []).map((prefix) => [prefix.toLowerCase(), a.name]),
);

function detectAgent(text) {
  const head = text.trimStart();
  const lower = head.toLowerCase();
  for (const [prefix, name] of AGENT_PREFIXES) {
    if (lower.startsWith(prefix)) return name;
  }
  const m = head.match(AGENT_RE);
  return m ? canonicalAgent(m[1]) : null;
}

async function parseTranscript(file, sessionId) {
  const messages = [];
  const agentMeta = await loadAgentMeta(sessionId);
  let summaryTitle = null;
  let aiTitle = null;       // Claude Code's latest auto-title; used when a name is cleared
  let lastTimestamp = null;
  let agent = null;
  /*
   * What this conversation is actually running.
   *
   * Every `assistant` record carries `message.model` and a top-level `effort`,
   * so both are ground truth rather than a guess. Permission mode comes from
   * `permission-mode` records, which the CLI writes only when the mode changes
   * — so its absence means "never changed", not "unknown", and the app's own
   * sidecar fills that gap.
   *
   * Without this the run-bar chips reflected each device's localStorage, so the
   * same chat opened on a second device showed that device's last choices.
   */
  const observed = { model: null, effort: null, permissionMode: null };
  /*
   * Context size, from the LAST assistant record's usage.
   *
   * Not a sum across the session: cache reads repeat every turn, so totalling
   * them reported 749M against a 1M window on a long chat. The most recent
   * message's usage *is* the context the model is carrying.
   */
  let lastUsage = null;
  const skillCalls = new Map();   // Skill tool_use id -> skill name

  const rl = readline.createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }

    // Last write wins: these track the conversation's current state, not its
    // history, so a mode changed mid-chat reports the mode in force now.
    if (rec.type === 'permission-mode' && typeof rec.permissionMode === 'string') {
      observed.permissionMode = rec.permissionMode;
      continue;
    }
    if (rec.type === 'assistant' && !rec.isSidechain) {
      const model = rec.message?.model;
      if (typeof model === 'string' && model) observed.model = model;
      if (typeof rec.effort === 'string' && rec.effort) observed.effort = rec.effort;
      if (rec.message?.usage) lastUsage = rec.message.usage;
    }

    if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string') {
      aiTitle = rec.aiTitle;
      continue;
    }

    if (rec.type === 'summary' && typeof rec.summary === 'string') {
      summaryTitle = rec.summary;
      continue;
    }

    // Subagent traffic belongs to a sidechain, not the main conversation.
    if (rec.isSidechain) continue;

    /*
     * v79: a local slash command's answer (/context, /usage…) is written as a
     * `system/local_command` record wrapping <local-command-stdout>. It was
     * stripped as noise, so the command showed no result after a reload.
     */
    if (rec.type === 'system' && rec.subtype === 'local_command') {
      const out = localCommandOutput(rec.content);
      if (out) messages.push({ role: 'assistant', text: out, tools: [], timestamp: rec.timestamp ?? null });
      continue;
    }
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;

    const content = rec.message?.content;
    if (typeof rec.timestamp === 'string') lastTimestamp = rec.timestamp;

    if (rec.type === 'user') {
      if (isToolResultOnly(content)) continue;
      const raw = typeof content === 'string' ? content : rawTextFromContent(content);
      const note = parseTaskNotification(raw);
      if (note) {
        // A subagent's result comes back as a synthetic user turn wrapping an
        // XML block. Rendering it verbatim showed a message you never sent, so
        // it is folded into the assistant message that spawned the subagent.
        attachAgentResult(messages, agentMeta, note);
        continue;
      }
      // `isMeta` marks text the harness injected under the user role — never
      // something typed. Rendering it as a user bubble made a loaded skill's
      // whole instruction file look like the user had written it.
      if (rec.isMeta) {
        const note = metaNote(raw, rec, skillCalls);
        if (note) messages.push({ role: 'note', ...note, timestamp: rec.timestamp ?? null });
        continue;
      }
      // v79: the command itself, recorded as <command-name> tags, shown as typed.
      const command = typeof raw === 'string' ? commandTyped(raw) : null;
      if (command) {
        messages.push({ role: 'user', text: command, timestamp: rec.timestamp ?? null });
        continue;
      }
      const text = textFromContent(content);
      if (!text) continue;
      if (!messages.length && agent === null) {
        agent = detectAgent(text) ?? false;   // false = confirmed human, not "unchecked"
      }
      messages.push({ role: 'user', text, timestamp: rec.timestamp ?? null });
    } else {
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === 'tool_use' && b.name === 'Skill' && typeof b.input?.skill === 'string') {
          skillCalls.set(b.id, b.input.skill);
        }
      }
      const text = textFromContent(content);
      const tools = toolsFromContent(content);
      const thinking = thinkingFromContent(content);
      if (!text && !tools.length && !thinking) continue;
      const msg = { role: 'assistant', text, tools, timestamp: rec.timestamp ?? null };
      if (thinking) msg.thinking = thinking;
      const spawned = agentSpawns(content, agentMeta);
      if (spawned.length) msg.agents = spawned;
      messages.push(msg);
    }
  }

  return { messages, summaryTitle, aiTitle, lastTimestamp, agent: agent || null, observed, lastUsage };
}

/**
 * The first human message with any substance, tidied into a title.
 *
 * Strips what makes a raw opening line a poor name: `@path` mentions, a leading
 * slash command, and the "Attached files…" block the app appends to a message.
 * A message that is nothing but those (an interrupted "@ac") is skipped in
 * favour of the next one. This is the instant, free fallback shown until the
 * generated `autoTitle` arrives, or if it never does.
 */
export function cleanFirstMessage(messages) {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const t = substantiveText(m.text);
    if (t) return t.length > 90 ? `${t.slice(0, 87)}...` : t;
  }
  return null;
}

/**
 * A human message minus what carries no meaning for a title, or null if
 * nothing is left. Shared with lib/titles.js, which picks the messages it
 * shows the model the same way — otherwise "@ac", an interrupt marker and a
 * bare path filled its three-message excerpt and the real request never made
 * it in (measured: "Mobile Project Work" for this feature's own chat).
 */
export function substantiveText(text) {
  if (typeof text !== 'string' || /^\[Request interrupted/.test(text.trim())) return null;
  const t = text
    .replace(/\n+Attached files \(read these from the workspace\):[\s\S]*$/, '')
    .replace(/(^|\n+)My open tasks for this chat[\s\S]*$/, '')
    // v76: the hidden Steps status line (public/app.js stepsStatusLine), always last.
    .replace(/\n*\[Steps: [^\n]*\]\s*$/, '')
    // A project chat's header line (v70, public/app.js send()), always last.
    .replace(/(^|\n+)Project: [^\n]*\(`[^`\n]+\/`\)\.[^\n]*$/, '')
    .replace(/^\s*\/[\w:-]+/, '')
    .replace(/(^|\s)@\S*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.replace(/[^\p{L}\p{N}]/gu, '').length < 3 ? null : t;
}

/*
 * A chat's name when nobody has named it, short of the generated `autoTitle`,
 * which callers apply on top (`m.name ?? m.autoTitle ?? deriveTitle(…)`) so a
 * new one shows without reparsing the transcript. Claude Code's own auto-title
 * ranks below a compaction summary: it titles once, from the first message, so
 * an opening that said little (an interrupted "@ac") gives it nothing to go on.
 */
function deriveTitle({ messages, summaryTitle, aiTitle }) {
  if (summaryTitle) return summaryTitle.slice(0, 120);
  if (aiTitle) return aiTitle.slice(0, 120);
  return cleanFirstMessage(messages) ?? 'Untitled chat';
}

/** Messages and agent flag for naming a chat (lib/titles.js). */
export async function titleSource(id) {
  if (!isValidId(id)) return null;
  try {
    const parsed = await parseTranscript(fileFor(id), id);
    return { messages: parsed.messages, summaryTitle: parsed.summaryTitle, aiTitle: parsed.aiTitle, agent: parsed.agent };
  } catch {
    return null;
  }
}

const summaryCache = new Map();

/** A chat's project fields as the API returns them. */
function projectFields(m) {
  return {
    project: m.project ?? null,
    part: m.part ?? null,
    side: Boolean(m.side),
    prevSession: m.prevSession ?? null,
    loose: Boolean(m.loose),
  };
}

export function isValidId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id);
}

function fileFor(id) {
  return path.join(SESSION_DIR, `${id}.jsonl`);
}

/**
 * One chat's list summary, parsed at most once per transcript version.
 *
 * Parses in progress are shared: a request that arrives while another (or the
 * start-up warm-up) is parsing the same transcript waits for that parse rather
 * than starting its own. Cold, the whole store takes ~4.6 s (597 transcripts),
 * so doubling it was what a first load after a restart paid.
 */
const summarising = new Map();   // id -> { key, promise }

function summaryFor(id, file, stat) {
  const fm = folderMatchersNow();
  const key = `${stat.mtimeMs}:${stat.size}:${fm.sig}`;
  const cached = summaryCache.get(id);
  if (cached && cached.key === key) return cached.summary;
  const pending = summarising.get(id);
  if (pending && pending.key === key) return pending.promise;

  const promise = (async () => {
    const parsed = await parseTranscript(file);
    const summary = {
      id,
      title: deriveTitle(parsed),
      agent: parsed.agent,
      messageCount: parsed.messages.length,
      // Inferred once per transcript change (this summary is cached by mtime+size).
      folder: inferFolder(parsed.messages, fm.m),
      lastLine: lastLineOf(parsed.messages),
      lastModified: stat.mtime.toISOString(),
      sizeBytes: stat.size,
    };
    summaryCache.set(id, { key, summary });
    return summary;
  })()
    .catch(() => null)
    .finally(() => { if (summarising.get(id)?.promise === promise) summarising.delete(id); });
  summarising.set(id, { key, promise });
  return promise;
}

/**
 * The last thing Claude said, as one plain line: the chain on a project page
 * shows it under each part. Markdown is flattened and code blocks dropped,
 * since a line of a diff says nothing about where the chat got to.
 */
export function lastLineOf(messages, max = 160) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'assistant' || typeof m.text !== 'string') continue;
    const plain = m.text
      .replace(/```[\s\S]*?(?:```|$)/g, ' ')          // fenced code, closed or not
      .replace(/`([^`\n]*)`/g, '$1')                    // inline code keeps its text
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')        // links and images keep their label
      // Line patterns use [ \t], not \s: \s crosses newlines and glued lines together.
      .replace(/^[ \t]*\|?[ \t:|-]*-{3}[ \t:|-]*$/gm, '')        // table separator rows
      .replace(/^[ \t]*#{1,6}[ \t]+(.*?)[.:!?]?[ \t]*$/gm, '$1.')  // a heading ends its own sentence
      .replace(/^[ \t]*(?:>[ \t]?|[-*+][ \t]+|\|)/gm, '')          // quotes, bullets, table edges
      .replace(/\|/g, ' ')
      .replace(/\*\*|__|~~|\*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) continue;
    return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
  }
  return null;
}

/**
 * Parse every transcript once at start-up, so the first list after a restart
 * is served from cache instead of making the first person to open the app wait.
 */
export async function warmSessions() {
  const t0 = Date.now();
  const n = (await listSessions()).length;
  return { n, ms: Date.now() - t0 };
}

const RECENT_LINE_MS = 7 * 86_400_000;   // v77: open-chat tiles need a last line before the chat loads

export async function listSessions() {
  let entries;
  try {
    entries = await fs.readdir(SESSION_DIR);
  } catch {
    return [];
  }

  const meta = await loadMeta();
  const lists = await listSummaries(meta);   // v98: steps, decisions, heads-up per list
  const out = [];
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const id = entry.slice(0, -'.jsonl'.length);
    if (!isValidId(id)) continue;

    const file = path.join(SESSION_DIR, entry);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      continue;
    }

    // The custom name is applied after the cache lookup, not baked into it, so
    // a rename shows up immediately without invalidating parsed transcripts.
    const m = meta[id] ?? {};
    const named = (summary) => ({
      ...summary,
      title: m.name ?? m.autoTitle ?? summary.title,
      group: m.group ?? null,
      openTodos: lists.get(listIdFor(id, meta[id]))?.open ?? 0,   // v76: the chat's steps list
      openDecisions: lists.get(listIdFor(id, meta[id]))?.decisions.length ?? 0,   // v98
      newNotes: lists.get(listIdFor(id, meta[id]))?.notes ?? 0,                   // v98
      archived: Boolean(m.archived),
      pinned: Boolean(m.pinned),
      ...projectFields(m),
      // Project chats, agent runs and (v77) chats from the last week ship it —
      // those are what tiles show. 600 lines nobody reads would bloat every refresh.
      lastLine: m.project || summary.agent || Date.now() - stat.mtimeMs < RECENT_LINE_MS
        ? (summary.lastLine ?? null) : undefined,
    });

    const summary = await summaryFor(id, file, stat);
    if (summary) out.push(named(summary));
  }

  out.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
  return out;
}

/**
 * A chat's display name, cheaply.
 *
 * Reads the sidecar and the already-parsed summary cache only — never reparses
 * a transcript. Used for notification titles, where knowing *which* chat
 * finished is the whole point, and where blocking on a large parse would be a
 * poor trade for a line of text.
 */
export async function sessionTitle(id) {
  if (!isValidId(id)) return null;
  const meta = await loadMeta();
  if (meta[id]?.name) return meta[id].name;
  if (meta[id]?.autoTitle) return meta[id].autoTitle;
  return summaryCache.get(id)?.summary?.title ?? null;
}

/**
 * A chat's display name, deriving it from the transcript when the summary
 * cache hasn't seen the chat yet. For files the app writes (task lists), where
 * "Untitled chat" because no one had opened the drawer would be wrong.
 */
export async function displayTitle(id) {
  const quick = await sessionTitle(id);
  if (quick) return quick;
  const src = await titleSource(id);
  return src ? deriveTitle(src) : null;
}

/*
 * Parsed transcripts for opening a chat (v72), keyed like the list cache by
 * the transcript's mtime+size, plus its subagents folder (a new subagent adds a
 * file there). Re-parsing on every open cost 60–200 ms for a long chat.
 * Bounded: a long parsed chat is a few MB in memory.
 */
const sessionCache = new Map();   // id -> { key, parsed }, oldest first
const SESSION_CACHE_MAX = 12;

async function parsedSession(id, file, stat) {
  let sub = 0;
  try { sub = (await fs.stat(path.join(SESSION_DIR, id, 'subagents'))).mtimeMs; } catch { /* none */ }
  const key = `${stat.mtimeMs}:${stat.size}:${sub}`;
  const hit = sessionCache.get(id);
  if (hit && hit.key === key) {
    sessionCache.delete(id);        // most recently used last
    sessionCache.set(id, hit);
    return hit.parsed;
  }
  const parsed = await parseTranscript(file, id);
  sessionCache.set(id, { key, parsed });
  while (sessionCache.size > SESSION_CACHE_MAX) sessionCache.delete(sessionCache.keys().next().value);
  return parsed;
}

export async function getSession(id) {
  if (!isValidId(id)) return null;
  const file = fileFor(id);
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    return null;
  }
  const parsed = await parsedSession(id, file, stat);
  const meta = await loadMeta();
  const m = meta[id] ?? {};
  // Lazy backfill: an existing chat gets a generated name when next opened,
  // never from the list, so opening the drawer can't set off dozens of calls.
  if (!m.name && !m.autoTitle && !parsed.agent && parsed.messages.length) maybeAutoTitle(id);
  return {
    id,
    title: m.name ?? m.autoTitle ?? deriveTitle(parsed),
    agent: parsed.agent,
    group: m.group ?? null,
    archived: Boolean(m.archived),
    pinned: Boolean(m.pinned),
    ...projectFields(m),
    lastModified: stat.mtime.toISOString(),
    messages: parsed.messages,
    settings: resolveSessionSettings(parsed.observed, m),
    context: resolveContext(parsed.lastUsage, parsed.observed.model),
  };
}

/*
 * Context windows are model-dependent, and getting this wrong is not cosmetic:
 * a Haiku chat at 150k is at 75%, not 15%. The figure comes from the last
 * message's usage, never a sum.
 */
const CONTEXT_WINDOWS = [
  [/haiku/i, 200_000],
  [/sonnet-4-5|sonnet-4\b/i, 200_000],
];
const DEFAULT_WINDOW = 1_000_000;

export function windowFor(model) {
  const name = String(model ?? '');
  // `opus[1m]` and friends force the 1M window regardless of the family's
  // default, so the suffix has to win or the percentage is computed against
  // 200k for a model actually carrying a million tokens.
  if (/\[1m\]$/i.test(name)) return 1_000_000;
  const hit = CONTEXT_WINDOWS.find(([re]) => re.test(name));
  return hit ? hit[1] : DEFAULT_WINDOW;
}

export function resolveContext(usage, model) {
  if (!usage) return null;
  const used = (usage.input_tokens ?? 0)
    + (usage.cache_read_input_tokens ?? 0)
    + (usage.cache_creation_input_tokens ?? 0);
  if (!used) return null;
  const window = windowFor(model);
  return { used, window, model: model ?? null, pct: Math.round((used / window) * 100) };
}

/**
 * What the run bar should show for this conversation.
 *
 * The transcript wins where it speaks — it records what actually ran. The
 * sidecar covers what the transcript cannot: a chat the app launched but which
 * has no turns yet, and a permission mode that was never changed and so was
 * never written. `null` means "inherit the default", which the client resolves.
 */
export function resolveSessionSettings(observed = {}, meta = {}) {
  /*
   * Precedence, highest first:
   *
   *   chosen      what the user explicitly picked in the run bar
   *   transcript  what actually ran most recently
   *   app         what the app last launched this chat with
   *   default     nothing known
   *
   * Transcript-first was wrong for choices: the transcript records history, so
   * an old `permission-mode` record overrode a newer choice and the setting
   * reverted on the next open. It stays ahead of the plain launch values so a
   * chat continued from the terminal on another model still reads correctly.
   */
  const picks = meta.chosen ?? {};
  const pick = (key) => {
    if (picks[key]) return { value: picks[key], source: 'chosen' };
    if (observed[key]) return { value: observed[key], source: 'transcript' };
    if (meta[key]) return { value: meta[key], source: 'app' };
    return { value: null, source: 'default' };
  };
  return {
    model: pick('model'),
    effort: pick('effort'),
    permissionMode: pick('permissionMode'),
  };
}
