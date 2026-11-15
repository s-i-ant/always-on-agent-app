/**
 * Projects (v70): a project is a chain of chats about one piece of work.
 *
 * A project *is* a folder in the projects folder (`<projects>/<id>`, set in
 * Settings, lib/settings.js); there is no separate project store. Its
 * `CLAUDE.md` is the brief. Which chats belong to it is chat metadata (`project`, `part`,
 * `side`, `prevSession` in the sidecar, lib/sessions.js), so a folder moved to
 * the archive area keeps its chats: they are matched by folder name.
 *
 * App-only state, `data/projects.json`, holds learned rules: "always add chats
 * working in `~/projects/x` to this project".
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { WORKSPACE_DIR, DATA_DIR, PROJECTS_FILE, TODOS_DIR, PROJECT_DOMAINS } from '../config.js';
import { projectSettings } from './settings.js';
import {
  listSessions, setSessionMeta, isValidProjectId, relinkSessions, unlinkSessions,
} from './sessions.js';
import { resolveInWorkspace } from './files.js';
import { appendLists } from './todos.js';

const BRIEF = 'CLAUDE.md';
const BRIEF_MAX_READ = 256 * 1024;   // a brief is notes, not a corpus
const CODE_RE = /(?:~|\/home\/[^/\s]+)\/projects\/([A-Za-z0-9._-]+)/g;

/* ---------------- learned mappings ---------------- */

async function loadStore() {
  try {
    const raw = JSON.parse(await fs.readFile(PROJECTS_FILE, 'utf8'));
    return { mappings: raw.mappings && typeof raw.mappings === 'object' ? raw.mappings : {} };
  } catch {
    return { mappings: {} };
  }
}

async function saveStore(store) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(PROJECTS_FILE, JSON.stringify(store, null, 2));
}

/** A folder key as public/folder.js produces it: `~/projects/x` or `top/sub` in the workspace. */
function isFolderKey(s) {
  return typeof s === 'string' && s.length <= 300 && !s.includes('..') && !s.startsWith('/')
    && (/^~\/[^/]+\/[^/]+$/.test(s) || /^[^/~.][^/]*(?:\/[^/]+)?$/.test(s));
}

/**
 * Learn (or forget, with `project: null`) "chats in this folder belong to that
 * project", then file the loose chats that already match.
 */
export async function setMapping(folder, project) {
  if (!isFolderKey(folder)) throw new Error('Not a folder key.');
  if (project !== null && !isValidProjectId(project)) throw new Error('Not a project.');
  const store = await loadStore();
  if (project) store.mappings[folder] = project;
  else delete store.mappings[folder];
  await saveStore(store);
  if (project) await applyMappings(await listSessions(), store.mappings);
  return store.mappings;
}

/** Loose chats a learned rule claims. Idempotent: a chat with a project is skipped. */
async function applyMappings(sessions, mappings) {
  let filed = 0;
  // Oldest first: each joins as the next part, so a folder of past chats
  // filed at once gets parts in the order the work happened.
  const oldestFirst = [...sessions].sort((a, b) => new Date(a.lastModified) - new Date(b.lastModified));
  for (const s of oldestFirst) {
    const target = s.folder && mappings[s.folder];
    if (!target || s.project || s.loose || s.agent || s.archived) continue;
    await setSessionMeta(s.id, { project: target });
    filed += 1;
  }
  return filed;
}

/* ---------------- project folders ---------------- */

/** "04--garden-planner" -> "Garden planner". A numeric sort prefix is not part of the name. */
export function prettyName(id) {
  const bare = id.replace(/^\d\d--/, '').replace(/[-_]+/g, ' ').trim() || id;
  return bare.charAt(0).toUpperCase() + bare.slice(1);
}

/**
 * What a brief tells us: its H1 (the project's name) and the code folders it
 * names, most-mentioned first, with counts for resolving shared folders.
 */
export function readBrief(text) {
  const h1 = /^#[ \t]+(.+?)[ \t]*#*$/m.exec(text)?.[1]?.trim() || null;
  const counts = new Map();
  for (const [, name] of text.matchAll(CODE_RE)) {
    const key = `~/projects/${name.replace(/[.]+$/, '')}`;   // a sentence's full stop
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const code = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { h1, code, status: readStatus(text) };
}

/*
 * Project status (v97): the brief's `**Status:**` line, so the workspace is the
 * only store and an edit made in any editor is picked up on the next list. The
 * five states are the ones common project trackers use.
 */
export const STATES = [
  ['on-track', 'On track'], ['at-risk', 'At risk'], ['off-track', 'Off track'],
  ['on-hold', 'On hold'], ['complete', 'Complete'],
];
const STATUS_LINE_RE = /^\*\*Status:\*\*[ \t]*(.*)$/m;
const NOTE_MAX = 200;

/**
 * `{ state, note }` from a brief's Status line, or null if it has none. A line
 * that doesn't start with a state ("Phase 1 in progress") gives `state: null`
 * and the whole text as the note.
 */
export function readStatus(text) {
  const m = STATUS_LINE_RE.exec(text);
  if (!m) return null;
  const line = m[1].trim();
  for (const [state, label] of STATES) {
    const head = line.slice(0, label.length);
    if (head.toLowerCase() !== label.toLowerCase() || /\w/.test(line.charAt(label.length))) continue;
    const note = line.slice(label.length).replace(/^[ \t]*(?:[—–:-][ \t]*)?/, '');
    return { state, note };
  }
  return { state: null, note: line };
}

/** One line, trimmed and capped. */
export function cleanNote(note) {
  return String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}

/**
 * A brief with its Status line set (or removed, for `state: null`). Replaces
 * the first Status line; otherwise goes after the last `**Key:**` line of the
 * block under the H1 (Domain, Started), else after the H1, else at the
 * top after any frontmatter. Nothing else in the text changes.
 */
export function withStatus(text, { state, note } = {}) {
  const label = STATES.find(([s]) => s === state)?.[1];
  if (state != null && !label) throw new Error('Not a status.');
  const n = cleanNote(note);
  const line = label ? `**Status:** ${label}${n ? ` — ${n}` : ''}` : null;
  const m = STATUS_LINE_RE.exec(text);
  if (m) {
    if (line) return text.slice(0, m.index) + line + text.slice(m.index + m[0].length);
    const end = text.charAt(m.index + m[0].length) === '\n' ? m.index + m[0].length + 1 : m.index + m[0].length;
    return text.slice(0, m.index) + text.slice(end);
  }
  if (!line) return text;
  const lines = text.split('\n');
  const fmEnd = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  const h1 = lines.findIndex((l, i) => i > fmEnd && /^#[ \t]+/.test(l));
  let at;
  if (h1 >= 0) {
    // The key block: the first run of `**Key:**` lines after the H1, skipping
    // blank lines and a plain sentence before it (the brief's one-liner).
    let lastKey = -1;
    for (let i = h1 + 1; i < lines.length; i += 1) {
      if (/^\*\*[^*]+:\*\*/.test(lines[i])) lastKey = i;
      else if (/^#/.test(lines[i]) || lastKey >= 0) break;
    }
    at = lastKey >= 0 ? lastKey + 1 : h1 + 1;
    if (lastKey < 0) return [...lines.slice(0, at), '', line, ...lines.slice(at)].join('\n');
  } else {
    at = fmEnd + 1;
    return [...lines.slice(0, at), line, '', ...lines.slice(at)].join('\n');
  }
  return [...lines.slice(0, at), line, ...lines.slice(at)].join('\n');
}

async function readFolders(sub) {
  try {
    const entries = await fs.readdir(path.join(WORKSPACE_DIR, sub), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch {
    return [];
  }
}

async function describe(id, sub, area) {
  const rel = `${sub}/${id}`;
  const out = {
    id, name: prettyName(id), area, path: rel,
    brief: null, briefTokens: 0, code: [], status: null,
  };
  try {
    const file = path.join(WORKSPACE_DIR, rel, BRIEF);
    const stat = await fs.stat(file);
    if (!stat.isFile()) return out;
    out.brief = `${rel}/${BRIEF}`;
    out.briefTokens = Math.round(stat.size / 4);   // estimate: ~4 bytes per token
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(stat.size, BRIEF_MAX_READ));
      await fh.read(buf, 0, buf.length, 0);
      const { h1, code, status } = readBrief(buf.toString('utf8'));
      if (h1) out.name = h1.slice(0, 120);
      out.code = code;
      out.status = status;
    } finally {
      await fh.close();
    }
  } catch { /* no brief: name from the folder */ }
  return out;
}

/**
 * Which project each folder key points to, for "Add to X?".
 *
 * - `<projects>/<id>` always belongs to `<id>`.
 * - A code folder belongs to the brief that names it most. Briefs mention each
 *   other's code (one project's brief may name another's repo in passing), so
 *   a tie means no owner rather than a guess.
 * - A learned mapping overrides both.
 */
export function folderOwners(projects, mappings = {}) {
  const owners = {};
  const best = new Map();   // folder -> { id, n, tie }
  for (const p of projects) {
    if (p.area !== 'active') continue;
    owners[p.path] = p.id;
    for (const [folder, n] of p.code) {
      const cur = best.get(folder);
      if (!cur || n > cur.n) best.set(folder, { id: p.id, n, tie: false });
      else if (n === cur.n) cur.tie = true;
    }
  }
  for (const [folder, b] of best) if (!b.tie) owners[folder] = b.id;
  const active = new Set(projects.filter((p) => p.area === 'active').map((p) => p.id));
  for (const [folder, id] of Object.entries(mappings)) if (active.has(id)) owners[folder] = id;
  return owners;
}

/** The short header a project's first message carries. Claude reads the brief itself. */
export function projectHeader(p) {
  const parts = [`Project: ${p.name} (\`${p.path}/\`).`];
  if (p.brief) parts.push(`Brief: \`${p.brief}\` — read it before starting.`);
  const label = STATES.find(([s]) => s === p.status?.state)?.[1];
  if (label) parts.push(`Status: ${label}${p.status.note ? ` — ${p.status.note}` : ''}.`);
  if (p.codeFolders.length) parts.push(`Code: ${p.codeFolders.map((c) => `\`${c}\``).join(', ')}.`);
  return parts.join(' ');
}

/**
 * Every project folder with its chats.
 *
 * Active-area folders are all listed (the client offers the unused ones under
 * "+ New"); archive-area folders only when chats still point at them.
 */
export async function listProjects() {
  const settings = projectSettings();
  if (!settings.enabled) return { enabled: false, projects: [], missing: [], owners: {}, suggestions: [] };
  const store = await loadStore();
  let sessions = await listSessions();
  if (await applyMappings(sessions, store.mappings)) sessions = await listSessions();

  const byProject = new Map();
  for (const s of sessions) {
    if (!s.project || s.agent) continue;
    if (!byProject.has(s.project)) byProject.set(s.project, []);
    byProject.get(s.project).push(s);
  }

  const active = await readFolders(settings.dir);
  const archived = (await readFolders(settings.archiveDir)).filter((id) => byProject.has(id) && !active.includes(id));
  const projects = await Promise.all([
    ...active.map((id) => describe(id, settings.dir, 'active')),
    ...archived.map((id) => describe(id, settings.archiveDir, 'archive')),
  ]);

  const owners = folderOwners(projects, store.mappings);
  const learned = (id) => Object.entries(store.mappings).filter(([, v]) => v === id).map(([k]) => k);

  for (const p of projects) {
    const chats = (byProject.get(p.id) ?? []).filter((s) => !s.archived);
    const parts = chats.filter((s) => !s.side);
    const latest = parts.slice().sort((a, b) => (b.part ?? 0) - (a.part ?? 0)
      || new Date(b.lastModified) - new Date(a.lastModified))[0] ?? null;
    p.codeFolders = [...new Set([
      ...p.code.filter(([f]) => owners[f] === p.id).map(([f]) => f),
      ...learned(p.id),
    ])];
    p.learned = learned(p.id);
    delete p.code;
    p.chats = chats.length;
    p.parts = parts.length;
    p.sides = chats.length - parts.length;
    p.nextPart = Math.max(0, ...parts.map((s) => s.part ?? 0)) + 1;
    p.latest = latest ? { id: latest.id, title: latest.title, part: latest.part ?? null } : null;
    p.openTodos = chats.reduce((n, s) => n + (s.openTodos ?? 0), 0);
    p.lastModified = chats.reduce((t, s) => (s.lastModified > t ? s.lastModified : t), '') || null;
    p.header = projectHeader(p);
  }

  // Missing folders: chats point at a project whose folder is gone from both
  // areas (renamed or deleted). Listed so those chats are never stranded.
  const known = new Set(projects.map((p) => p.id));
  const missing = [...byProject.keys()].filter((id) => !known.has(id));

  const suggestions = sessions
    .filter((s) => !s.project && !s.loose && !s.agent && !s.archived && s.messageCount && s.folder && owners[s.folder])
    .map((s) => ({ session: s.id, project: owners[s.folder], folder: s.folder }));

  return { enabled: true, projects, missing, owners, suggestions };
}

/** One project by id, or null. */
export async function getProject(id) {
  if (!isValidProjectId(id)) return null;
  const { projects } = await listProjects();
  return projects.find((p) => p.id === id) ?? null;
}

/* ---------------- managing projects (v92) ---------------- */

/*
 * The app's only writes to the workspace outside uploads and handovers: create a
 * folder in the active area, rename one there, move one between the active and
 * archive areas, and edit a brief's H1. Every path is an area constant plus one
 * validated folder name, checked again by resolveInWorkspace. Nothing is deleted:
 * "Remove project" only unlinks chats.
 */

/** Optional numbered prefixes for a new folder (AAA_PROJECT_DOMAINS); empty means none. */
export const DOMAINS = PROJECT_DOMAINS;

/** The domain code a folder name starts with ("01--x" -> "01"), or null. */
const domainOf = (id) => /^(\d{1,3})--/.exec(id)?.[1] ?? null;

/**
 * "Garden planner" -> "garden-planner", or with domains configured,
 * "Garden planner", "01" -> "01--garden-planner". Throws when nothing usable is left.
 */
export function folderNameFor(name, domain, domains = DOMAINS) {
  if (domains.length && !domains.some(([d]) => d === domain)) throw new Error('Pick a domain.');
  const slug = String(name ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
  if (!slug) throw new Error('Give the project a name with some letters or numbers.');
  return domains.length ? `${domain}--${slug}` : slug;
}

/** A folder name typed for Rename: one path segment, no dot-names, no `..`. */
export function checkFolderName(name) {
  const n = String(name ?? '').trim();
  if (!isValidProjectId(n) || n.includes('..')) {
    throw new Error('A folder name can\'t contain / or \\, or start with a dot.');
  }
  return n;
}

/** The configured projects and archive folders. Every write needs Projects switched on. */
function areas() {
  const s = projectSettings();
  if (!s.enabled) throw new Error('Projects is switched off. Turn it on in Settings → Projects.');
  return { active: s.dir, archive: s.archiveDir };
}

function areaPath(sub, id) {
  const abs = resolveInWorkspace(`${sub}/${id}`);
  if (!abs || path.dirname(abs) !== path.join(WORKSPACE_DIR, sub)) throw new Error('Not a project folder.');
  return abs;
}

async function isDir(abs) {
  try { return (await fs.stat(abs)).isDirectory(); } catch { return false; }
}

/** Which area a project folder is in, or null. */
async function areaOf(id) {
  if (!isValidProjectId(id)) return null;
  const { active, archive } = areas();
  if (await isDir(areaPath(active, id))) return active;
  if (await isDir(areaPath(archive, id))) return archive;
  return null;
}

async function refuseTaken(id) {
  const { active, archive } = areas();
  for (const sub of [active, archive]) {
    try {
      await fs.lstat(areaPath(sub, id));
      throw new Error(`${sub}/${id} already exists.`);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

/** The stub brief a new folder starts with; the project's first chat fills it in. */
export function stubBrief(name, domain, today, domains = DOMAINS) {
  const label = domains.find(([d]) => d === domain)?.[1];
  return `# ${name}\n\n${label ? `**Domain:** ${domain} ${label}\n` : ''}**Started:** ${today}\n\n`
    + 'Brief to be written. The first chat in this project fills it in.\n';
}

/** Set a brief's H1 (the project's name): replace the first H1, else add one after any frontmatter. */
export function withH1(text, name) {
  const re = /^#[ \t]+.+$/m;
  if (re.test(text)) return text.replace(re, () => `# ${name}`);   // a function: `$&` in a name stays literal
  const fm = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? '';
  return `${fm}# ${name}\n\n${text.slice(fm.length).replace(/^\n+/, '')}`;
}

function cleanName(name) {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!n) throw new Error('The name can\'t be empty.');
  return n;
}

const localDate = () => new Date().toLocaleDateString('en-CA');   // YYYY-MM-DD, server's zone

/** Every folder in the active area, read now, with whether it has a brief and how many chats. */
export async function listProjectFolders() {
  const sessions = await listSessions();
  const chats = new Map();
  for (const s of sessions) {
    if (s.project && !s.agent && !s.archived) chats.set(s.project, (chats.get(s.project) ?? 0) + 1);
  }
  const { active } = areas();
  const folders = await Promise.all((await readFolders(active)).map(async (id) => {
    const p = await describe(id, active, 'active');
    return { id, name: p.name, path: p.path, brief: Boolean(p.brief), chats: chats.get(id) ?? 0 };
  }));
  folders.sort((a, b) => a.id.localeCompare(b.id));
  return { area: active, folders, domains: DOMAINS };
}

/** Create `<projects>/<slug>/` (or `<NN--slug>` with domains) with a stub brief. */
export async function createProjectFolder(name, domain) {
  const display = cleanName(name);
  const id = folderNameFor(display, domain);
  await refuseTaken(id);
  const abs = areaPath(areas().active, id);
  await fs.mkdir(abs);   // not recursive: a folder that appeared meanwhile fails here
  await fs.writeFile(path.join(abs, BRIEF), stubBrief(display, domain, localDate()), { flag: 'wx' });
  return { id };
}

/** The project's Steps file in app storage (lib/todos.js locate). */
const stepsFile = (id) => path.join(TODOS_DIR, `project--${encodeURIComponent(id)}.md`);

/** Move a project's Steps (and v98 decisions, heads-up) to another project: rename the file, or append to the target's lists. */
async function moveSteps(from, to) {
  const src = stepsFile(from);
  try { await fs.access(src); } catch { return; }
  let target = true;
  try { await fs.access(stepsFile(to)); } catch { target = false; }
  if (!target) { await fs.rename(src, stepsFile(to)); return; }
  // v98: decisions and heads-up travel with the steps.
  await appendLists(`project--${from}`, `project--${to}`);
  await fs.unlink(src);
}

/** Learned folder rules for `from` now point at `to`. */
async function moveMappings(from, to) {
  const store = await loadStore();
  let changed = false;
  for (const [k, v] of Object.entries(store.mappings)) {
    if (v !== from) continue;
    if (to) store.mappings[k] = to;
    else delete store.mappings[k];
    changed = true;
  }
  if (changed) await saveStore(store);
}

const chatsOf = async (id) => (await listSessions()).filter((s) => s.project === id && !s.agent);

/**
 * Point every chat of `from` at `to`, with its rules and Steps.
 * Link: `to` must be an active folder with no chats; parts keep their numbers.
 * Merge: `to` must be an active project; the chain is appended after its newest part.
 */
export async function relinkProject(from, to, { merge = false } = {}) {
  if (!isValidProjectId(from) || !isValidProjectId(to)) throw new Error('Not a project.');
  if (from === to) throw new Error('That is this project.');
  const { active } = areas();
  if (await areaOf(to) !== active) throw new Error(`${active}/${to} doesn't exist.`);
  if (!merge && (await chatsOf(to)).length) {
    throw new Error(`${prettyName(to)} already has chats. Use Merge to combine the two.`);
  }
  const moved = await relinkSessions(from, to, { merge });
  await moveMappings(from, to);
  await moveSteps(from, to);
  return { id: to, moved };
}

/** Rename the display name (brief H1) and/or the folder. Returns the project's id afterwards. */
export async function renameProject(id, { name, folder } = {}) {
  const sub = await areaOf(id);
  if (!sub) throw new Error('This project\'s folder was not found. Use Link to another folder instead.');
  let cur = id;
  if (folder !== undefined && folder !== null && String(folder).trim() !== id) {
    const next = checkFolderName(folder);
    await refuseTaken(next);
    // Chats can still point at a folder that is gone (a "folder not found" card).
    if ((await chatsOf(next)).length) throw new Error(`Chats already point at ${next}. Pick another name.`);
    await fs.rename(areaPath(sub, id), areaPath(sub, next));
    await relinkSessions(id, next, { paths: { from: `${sub}/${id}`, to: `${sub}/${next}` } });
    await moveMappings(id, next);
    await moveSteps(id, next);
    cur = next;
  }
  if (name !== undefined && name !== null) {
    const display = cleanName(name);
    const file = path.join(areaPath(sub, cur), BRIEF);
    let text = null;
    try { text = await fs.readFile(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (text === null) await fs.writeFile(file, stubBrief(display, domainOf(cur), localDate()), { flag: 'wx' });
    else if (readBrief(text).h1 !== display) await fs.writeFile(file, withH1(text, display));
  }
  return { id: cur };
}

/** Set (or clear, with `state: null`) the Status line in the project's brief. */
export async function setProjectStatus(id, { state = null, note = '' } = {}) {
  const sub = await areaOf(id);
  if (!sub) throw new Error('This project\'s folder was not found.');
  if (state !== null && !STATES.some(([s]) => s === state)) throw new Error('Not a status.');
  const file = path.join(areaPath(sub, id), BRIEF);
  let text = null;
  try { text = await fs.readFile(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (text === null) {
    if (state === null) return { id, status: null };
    text = stubBrief(prettyName(id), domainOf(id), localDate());
    await fs.writeFile(file, withStatus(text, { state, note }), { flag: 'wx' });
  } else {
    const next = withStatus(text, { state, note });
    if (next !== text) await fs.writeFile(file, next);
  }
  return { id, status: state === null ? null : { state, note: cleanNote(note) } };
}

/** Move a project folder between the active and archive areas. Chats follow by id. */
export async function setProjectArea(id, area) {
  const { active, archive } = areas();
  const want = area === 'archive' ? archive : area === 'active' ? active : null;
  if (!want) throw new Error('Area must be active or archive.');
  const sub = await areaOf(id);
  if (!sub) throw new Error('This project\'s folder was not found.');
  if (sub === want) return { id };
  try {
    await fs.lstat(areaPath(want, id));
    throw new Error(`${want}/${id} already exists.`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await fs.rename(areaPath(sub, id), areaPath(want, id));
  return { id };
}

/** Take a project out of the app: chats go loose, its rules go. The folder is untouched. */
export async function removeProject(id) {
  if (!isValidProjectId(id)) throw new Error('Not a project.');
  const unlinked = await unlinkSessions(id);
  await moveMappings(id, null);
  return { unlinked };
}
