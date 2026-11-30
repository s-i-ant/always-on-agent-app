import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';

import {
  TODOS_DIR, SESSION_DIR, WORKSPACE_DIR, GENERATED_PREFIX,
} from '../config.js';
import { resolveInWorkspace, toWorkspaceRelative } from './files.js';
import { getSessionMeta, setSessionMeta, displayTitle, allSessionMeta } from './sessions.js';
import { bumpRev } from './uistate.js';

/*
 * v76: STEPS. The human's list is now a build runbook shared by human and
 * Claude ("Steps"), and a list can serve many chats: a project's chats share
 * `project--<id>`, and a chat branched or continued outside a project inherits
 * its parent's list (`steps` in the sidecar). See listIdFor. Each step carries
 * a stable id and change marks in a trailing comment
 * (`<!-- step id=k3f9 changed=new by=claude -->`) and a Markdown body: the
 * indented lines under it. Claude edits through lib/steps-tools.js, which
 * refuses to touch done steps. CLAUDE.md § Steps.
 *
 * Original note (v57): chat task lists: a checklist per chat that belongs to the human, for
 * steering Claude. It is not Claude's own task tracking — that is read from the
 * transcript and shown alongside as a separate, read-only section.
 *
 * One Markdown file per chat. Format and rules: CLAUDE.md § Chat task lists.
 * Default home is TODOS_DIR (outside the workspace); a chat can be saved into a
 * workspace folder, recorded as `todoFile` in the chat's sidecar entry.
 */

const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const TASK_RE = /^([ \t]*)[-*+] \[( |x|X)\] (.*)$/;
const MY_RE = /^##\s+(my tasks|steps)\s*$/i;   // v76 writes "Steps"; v57–v75 files say "My tasks"
const STEP_META_RE = /\s*<!--\s*(?:step|decision|note)\b([^>]*?)-->\s*$/;   // v98: decisions and notes too
const STEP_ID_RE = /^[a-z0-9]{3,12}$/;
const MAX_BODY = 8000;
const PROJECT_PREFIX = 'project--';
const PLAN_RE = /^##\s+claude['’]s plan\s*$/i;
const DEC_RE = /^##\s+decisions\s*$/i;     // v98
const NOTE_RE = /^##\s+heads-up\s*$/i;     // v98
export const NOTE_KINDS = ['unverified', 'risk', 'side-effect', 'limit'];
const MAX_ANSWER = 1000;
const H2_RE = /^##\s+\S/;
const H1_RE = /^#\s+\S/;
const MAX_ITEMS = 200;
const MAX_TEXT = 500;
const PLAN_NOTE = "<!-- Managed by the app from Claude's own task list. Edits here are overwritten. -->";

/* ---------------- format ---------------- */

/**
 * Parse a task file.
 *
 * Returns `{ head, mine, other }`:
 *   head   lines before the first `##` heading, minus frontmatter and the H1
 *   mine   My tasks entries: `{kind:'task', text, done, depth}` or `{kind:'raw', line}`
 *   other  any other `##` sections, verbatim, in order
 * `## Claude's plan` is dropped — it is regenerated on every write.
 *
 * A file with no `## My tasks` heading (bare checkboxes, typed in Obsidian) is
 * read as if its whole body were My tasks.
 */
export function parseTodoFile(text) {
  let lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close !== -1) lines = lines.slice(close + 1);
  }
  const head = [];
  const sections = [];
  let cur = null;
  for (const line of lines) {
    if (H2_RE.test(line)) {
      cur = { heading: line, lines: [] };
      sections.push(cur);
    } else if (cur) cur.lines.push(line);
    else head.push(line);
  }
  // Drop the H1 title; it is regenerated.
  const h1 = head.findIndex((l) => l.trim());
  if (h1 !== -1 && H1_RE.test(head[h1])) head.splice(h1, 1);

  let myLines;
  const mySec = sections.find((s) => MY_RE.test(s.heading));
  const restHead = trimBlank(head);
  if (mySec) myLines = mySec.lines;
  else if (!sections.length || restHead.some((l) => TASK_RE.test(l))) {
    myLines = [...restHead];
    restHead.length = 0;
  } else myLines = [];

  const mine = parseEntries(myLines);
  // v98: Decisions and Heads-up share the entry format; absent sections read as empty.
  const decisions = parseEntries(sections.find((s) => DEC_RE.test(s.heading))?.lines ?? []);
  const notes = parseEntries(sections.find((s) => NOTE_RE.test(s.heading))?.lines ?? []);
  const other = sections
    .filter((s) => !MY_RE.test(s.heading) && !PLAN_RE.test(s.heading) && !DEC_RE.test(s.heading) && !NOTE_RE.test(s.heading))
    .map((s) => ({ heading: s.heading, lines: trimBlank(s.lines) }));
  return { head: restHead, mine, other, decisions, notes };
}

/** Checkbox lines with their trailing metadata, and the raw lines between them. */
function parseEntries(lines) {
  return trimBlank(lines).map((line) => {
    const m = line.match(TASK_RE);
    if (!m) return { kind: 'raw', line };
    const indent = m[1].replace(/\t/g, '  ').length;
    const { text, attrs } = splitMeta(m[3].trim());
    const e = {
      kind: 'task', text, done: m[2] !== ' ', depth: Math.min(6, Math.floor(indent / 2)),
      id: STEP_ID_RE.test(attrs.id ?? '') ? attrs.id : null,
      changed: ['new', 'edit'].includes(attrs.changed) ? attrs.changed : null,
      by: attrs.by === 'claude' ? 'claude' : null,
    };
    if (ID_RE.test(attrs.from ?? '')) e.from = attrs.from;            // v98: decision's chat
    if (NOTE_KINDS.includes(attrs.kind)) e.tag = attrs.kind;          // v98: heads-up kind
    if (attrs.unheard === '1') e.unheard = true;                     // v98: answered, Claude not yet told
    return e;
  });
}

function trimBlank(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a].trim()) a += 1;
  while (b > a && !lines[b - 1].trim()) b -= 1;
  return lines.slice(a, b);
}

/** The tasks as the API exposes them: `key` is the entry index at read time. */
export function itemsOf(parsed) {
  return entryItems(parsed.mine);
}

function entryItems(entries) {
  const out = [];
  let cur = null;
  entries.forEach((e, i) => {
    if (e.kind === 'task') {
      cur = { key: i, id: e.id ?? null, text: e.text, done: e.done, depth: e.depth,
        changed: e.changed ?? null, by: e.by ?? null, bodyLines: [] };
      if (e.from) cur.from = e.from;
      if (e.tag) cur.tag = e.tag;
      if (e.unheard) cur.unheard = true;
      out.push(cur);
    } else if (cur) cur.bodyLines.push(e.line);
  });
  for (const it of out) {
    it.body = dedent(trimBlank(it.bodyLines)).split('\n').map(unescapeBox).join('\n');
    delete it.bodyLines;
  }
  return out;
}

/** `<!-- step id=… changed=… by=… -->` off the end of a task line. */
function splitMeta(text) {
  const m = text.match(STEP_META_RE);
  if (!m) return { text, attrs: {} };
  const attrs = {};
  for (const [, k, v] of m[1].matchAll(/(\w+)=(\S+)/g)) attrs[k] = v;
  return { text: text.slice(0, m.index).trim(), attrs };
}

function joinMeta(e, tag = 'step') {
  const a = [`id=${e.id}`];
  if (e.changed) a.push(`changed=${e.changed}`);
  if (e.by) a.push(`by=${e.by}`);
  if (e.from) a.push(`from=${e.from}`);
  if (e.tag) a.push(`kind=${e.tag}`);
  if (e.unheard) a.push('unheard=1');
  return `${e.text} <!-- ${tag} ${a.join(' ')} -->`;
}

/** Remove the indent the body shares (it sits under its step's checkbox). */
function dedent(lines) {
  const ind = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length));
  const n = Number.isFinite(ind) ? ind : 0;
  return lines.map((l) => l.replace(/\t/g, '  ').slice(Math.min(n, l.match(/^ */)[0].length))).join('\n');
}

function newStepId(taken) {
  for (;;) {
    const id = Math.random().toString(36).slice(2, 6);
    if (id.length >= 3 && !taken.has(id)) { taken.add(id); return id; }
  }
}

/** Every step gets an id before it is written, so tools can address it. Mutates. */
export function assignIds(parsed) {
  // v98: one id space across steps, decisions and notes.
  const all = [...parsed.mine, ...(parsed.decisions ?? []), ...(parsed.notes ?? [])];
  const taken = new Set(all.filter((e) => e.kind === 'task' && e.id).map((e) => e.id));
  const seen = new Set();
  for (const e of all) {
    if (e.kind !== 'task') continue;
    if (!e.id || seen.has(e.id)) e.id = newStepId(taken);
    seen.add(e.id);
  }
  return parsed;
}

function cleanItem(i) {
  if (!i || typeof i.text !== 'string') return null;
  // A comment in the title would be read back as step metadata.
  const text = i.text.replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (!text) return null;
  const depth = Math.max(0, Math.min(6, Math.floor(Number(i.depth) || 0)));
  const key = Number.isInteger(i.key) ? i.key : null;
  const out = { key, text, done: Boolean(i.done), depth,
    id: STEP_ID_RE.test(i.id ?? '') ? i.id : null,
    changed: ['new', 'edit'].includes(i.changed) ? i.changed : null,
    by: i.by === 'claude' ? 'claude' : null };
  if (typeof i.body === 'string') out.body = i.body.replace(/\r\n?/g, '\n').slice(0, MAX_BODY).replace(/\s+$/, '');
  return out;
}

/**
 * 1.0.1: a checklist line inside a body (`- [ ] …`) would read back as a step of its own,
 * so its brackets get a Markdown escape on write (renders the same) and lose it on read.
 */
const BODY_BOX_RE = /^(\s*[-*+] )\[( |x|X)\]/;
const BODY_BOX_ESC_RE = /^(\s*[-*+] )\\\[( |x|X)\\\]/;
const escapeBox = (l) => l.replace(BODY_BOX_RE, '$1\\[$2\\]');
const unescapeBox = (l) => l.replace(BODY_BOX_ESC_RE, '$1[$2]');

/** A body as file lines, indented under its step so Markdown keeps it in the list item. */
function bodyLines(body, depth) {
  if (!body) return [];
  const pad = '  '.repeat(depth + 1);
  return body.split('\n').map((l) => ({ kind: 'raw', line: l.trim() ? pad + escapeBox(l) : '' }));
}

/**
 * Replace the tasks in `parsed.mine` with `items`, keeping every non-task line.
 *
 * A raw line (a note, a blank line) travels with the task above it, matched by
 * that task's `key` from the read — so reordering moves a task's notes with it,
 * and deleting a task drops none of them: orphaned notes go to the end.
 */
export function replaceItems(parsed, items) {
  const top = [];
  const after = new Map();
  let anchor = null;
  parsed.mine.forEach((e, i) => {
    if (e.kind === 'task') { anchor = i; return; }
    if (anchor === null) top.push(e);
    else {
      if (!after.has(anchor)) after.set(anchor, []);
      after.get(anchor).push(e);
    }
  });
  const mine = [...top];
  const used = new Set();
  for (const raw of items.slice(0, MAX_ITEMS)) {
    const it = cleanItem(raw);
    if (!it) continue;
    mine.push({ kind: 'task', text: it.text, done: it.done, depth: it.depth, id: it.id, changed: it.changed, by: it.by });
    // v76: a supplied body replaces the lines under the step; without one, they travel by key.
    if ('body' in it) {
      mine.push(...bodyLines(it.body, it.depth));
      if (it.key !== null && after.has(it.key)) used.add(it.key);
    } else if (it.key !== null && after.has(it.key) && !used.has(it.key)) {
      mine.push(...after.get(it.key));
      used.add(it.key);
    }
  }
  for (const [k, raws] of after) if (!used.has(k)) mine.push(...raws);
  return { ...parsed, mine };
}

function localIso(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0');
  const local = new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${local}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

function yamlString(s) {
  return /^[\w ().,'&+-]*$/.test(s) && !/^[\s-]/.test(s) ? s : JSON.stringify(s);
}

/** Serialise. `updated` is passed in so a no-op rewrite can be detected. */
export function serialiseTodoFile({ id, title, parsed, claude, updated = localIso() }) {
  const project = id.startsWith(PROJECT_PREFIX);
  const out = ['---', project ? `list: ${yamlString(id)}` : `session: ${id}`,
    `${project ? 'project' : 'chat'}: ${yamlString(title || 'Untitled chat')}`, `updated: ${updated}`, '---',
    `# Steps — ${title || 'Untitled chat'}`, ''];
  if (parsed.head.length) out.push(...parsed.head, '');
  // v98: Decisions sit above Steps, as in the pane; written only when there are any.
  if (parsed.decisions?.length) out.push('## Decisions', ...entryLines(parsed.decisions, 'decision'), '');
  out.push('## Steps');
  out.push(...entryLines(parsed.mine, 'step'));
  if (parsed.notes?.length) out.push('', '## Heads-up', ...entryLines(parsed.notes, 'note'));
  // A shared list (project or inherited) has no single chat whose plan it could show.
  if (claude === undefined) {
    for (const s of parsed.other) out.push('', s.heading, ...s.lines);
    return `${out.join('\n')}\n`;
  }
  out.push('', "## Claude's plan", PLAN_NOTE);
  if (claude?.items?.length) {
    for (const t of claude.items) {
      const mark = t.status === 'completed' ? 'x' : ' ';
      out.push(`- [${mark}] ${oneLine(t.subject)}${t.status === 'in_progress' ? ' *(in progress)*' : ''}`);
    }
  } else out.push('_No tasks from Claude yet._');
  for (const s of parsed.other) out.push('', s.heading, ...s.lines);
  return `${out.join('\n')}\n`;
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

function entryLines(entries, tag) {
  return entries.map((e) => (e.kind === 'task'
    ? `${'  '.repeat(e.depth)}- [${e.done ? 'x' : ' '}] ${e.id ? joinMeta(e, tag) : e.text}` : e.line));
}

/* ---------------- decisions and heads-up (v98) ---------------- */

/*
 * A decision is a checkbox line (the question; [x] = decided) whose body holds
 * the context, the options as `N. **Label** (recommended) — description`, and
 * once decided `Decided: …` (plus `Note: …`). `Blocks: …` says what waits on it.
 * Anything else in the body is context, so a hand edit in Obsidian loses nothing.
 */
const OPTION_RE = /^\s*\d+\.\s+\*\*(.+?)\*\*(\s*\(recommended\))?(?:\s+[—–-]\s+(.*))?\s*$/;
const FIELD_RE = /^\s*(Decided|Note|Blocks):\s*(.*)$/;

export function splitDecision(body) {
  const out = { context: '', options: [], blocks: '', answer: '', note: '' };
  const ctx = [];
  for (const line of String(body ?? '').split('\n')) {
    const o = line.match(OPTION_RE);
    if (o) {
      out.options.push({ label: o[1].trim(), description: (o[3] ?? '').trim(), recommended: Boolean(o[2]) });
      continue;
    }
    const f = line.match(FIELD_RE);
    if (f) { out[{ Decided: 'answer', Note: 'note', Blocks: 'blocks' }[f[1]]] = f[2].trim(); continue; }
    ctx.push(line);
  }
  out.context = trimBlank(ctx).join('\n');
  return out;
}

export function joinDecision({ context = '', options = [], blocks = '', answer = '', note = '' }) {
  const parts = [];
  if (context.trim()) parts.push(context.replace(/\s+$/, ''));
  if (blocks) parts.push(`Blocks: ${oneLine(blocks)}`);
  if (options.length) {
    parts.push(options.map((o, i) => `${i + 1}. **${oneLine(o.label).replace(/\*\*/g, '')}**${o.recommended ? ' (recommended)' : ''}${
      o.description ? ` — ${oneLine(o.description)}` : ''}`).join('\n'));
  }
  if (answer) parts.push([`Decided: ${oneLine(answer)}`, note ? `Note: ${oneLine(note)}` : null].filter(Boolean).join('\n'));
  return parts.join('\n\n');
}

export function decisionsOf(parsed) {
  return entryItems(parsed.decisions ?? []).map((it) => ({
    id: it.id, question: it.text, decided: it.done, changed: it.changed, from: it.from ?? null,
    unheard: Boolean(it.done && it.unheard), ...splitDecision(it.body),
  }));
}

export function notesOf(parsed) {
  return entryItems(parsed.notes ?? []).map((it) => ({
    id: it.id, title: it.text, detail: it.body, kind: it.tag ?? 'limit', seen: it.done, changed: it.changed,
  }));
}

export function listsOf(parsed) {
  return { steps: itemsOf(parsed), decisions: decisionsOf(parsed), notes: notesOf(parsed) };
}

const cleanLine = (s, max = MAX_TEXT) => String(s ?? '').replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Whole-section rewrite from items: the section's lines before its first entry stay. */
function sectionEntries(entries, items, toEntry) {
  const first = entries.findIndex((e) => e.kind === 'task');
  const top = first === -1 ? entries : entries.slice(0, first);
  const out = [...top];
  for (const it of items.slice(0, MAX_ITEMS)) {
    const e = toEntry(it);
    if (!e) continue;
    out.push(e.entry, ...bodyLines(e.body, 0));
  }
  return out;
}

/** Context lines that would read back as an option or a field get a Markdown escape (renders the same). */
const guardContext = (text) => text.split('\n')
  .map((l) => (OPTION_RE.test(l) ? l.replace(/^(\s*\d+)\./, '$1\\.') : FIELD_RE.test(l) ? l.replace(/:/, '\\:') : l)).join('\n');

function decisionEntry(d) {
  const text = cleanLine(d?.question);
  if (!text) return null;
  const entry = { kind: 'task', text, done: Boolean(d.decided), depth: 0,
    id: STEP_ID_RE.test(d.id ?? '') ? d.id : null, changed: ['new', 'edit'].includes(d.changed) ? d.changed : null, by: null };
  if (ID_RE.test(d.from ?? '')) entry.from = d.from;
  if (d.decided && d.unheard) entry.unheard = true;
  const body = joinDecision({
    context: guardContext(String(d.context ?? '').replace(/\r\n?/g, '\n').slice(0, MAX_BODY)),
    options: (d.options ?? []).slice(0, 6), blocks: cleanLine(d.blocks), answer: d.decided ? cleanLine(d.answer, MAX_ANSWER) : '',
    note: d.decided ? cleanLine(d.note, MAX_ANSWER) : '',
  });
  return { entry, body };
}

function noteEntry(n) {
  const text = cleanLine(n?.title);
  if (!text) return null;
  const entry = { kind: 'task', text, done: Boolean(n.seen), depth: 0,
    id: STEP_ID_RE.test(n.id ?? '') ? n.id : null, changed: ['new', 'edit'].includes(n.changed) ? n.changed : null, by: null,
    tag: NOTE_KINDS.includes(n.kind) ? n.kind : 'limit' };
  return { entry, body: String(n.detail ?? '').replace(/\r\n?/g, '\n').slice(0, MAX_BODY).replace(/\s+$/, '') };
}

/** `parsed` with one section's items replaced (pure). */
export function withSection(parsed, section, items) {
  if (section === 'steps') return replaceItems(parsed, items);
  if (section === 'decisions') return { ...parsed, decisions: sectionEntries(parsed.decisions ?? [], items, decisionEntry) };
  if (section === 'notes') return { ...parsed, notes: sectionEntries(parsed.notes ?? [], items, noteEntry) };
  throw new Error(`Unknown section ${section}`);
}

/**
 * The user answers (or reopens) a decision. Pure; null when there's no such decision.
 * An answer is `unheard` until a message has carried it to Claude (`heard`).
 */
export function applyDecision(items, did, { answer, note, reopen, heard } = {}) {
  const i = items.findIndex((d) => d.id === did);
  if (i === -1) return null;
  const d = items[i];
  let next;
  if (heard) {
    if (!d.unheard) return items;
    next = { ...d, unheard: false };
  } else if (reopen) next = { ...d, decided: false, answer: '', note: '', changed: null, unheard: false };
  else {
    const a = cleanLine(answer, MAX_ANSWER);
    if (!a) return null;
    next = { ...d, decided: true, answer: a, note: cleanLine(note, MAX_ANSWER), changed: null, unheard: true };
  }
  return items.map((x, k) => (k === i ? next : x));
}

/** The user's "Got it" on a heads-up (or taking it back). Pure; null when there's no such note. */
export function applyNoteSeen(items, nid, seen = true) {
  const i = items.findIndex((n) => n.id === nid);
  if (i === -1) return null;
  return items.map((x, k) => (k === i ? { ...x, seen: Boolean(seen), changed: null } : x));
}

/* ---------------- Claude's own plan ---------------- */

const planCache = new Map();   // file -> { key, value }

/**
 * Claude's own task list, rebuilt from the transcript. Read-only here.
 *
 * Verified 2026-10-01 against real transcripts: `TaskCreate` input is
 * `{subject, description, activeForm}` and its result carries the new id at
 * `toolUseResult.task.id` (the text reads "Task #1 created successfully");
 * `TaskUpdate` input is `{taskId, status, …}`. `TodoWrite` appears in no
 * transcript on this box, so it isn't read. Subagent traffic (sidechain) is
 * ignored. The latest `ExitPlanMode` plan rides along for the UI.
 */
export async function deriveClaudePlan(id) {
  const file = path.join(SESSION_DIR, `${id}.jsonl`);
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    return { items: [], plan: null };
  }
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = planCache.get(file);
  if (hit && hit.key === key) return hit.value;

  const pending = new Map();   // tool_use id -> { name, input }
  const tasks = new Map();     // task id -> task
  let plan = null;
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"TaskCreate"') && !line.includes('"TaskUpdate"')
      && !line.includes('"ExitPlanMode"') && !line.includes('"tool_result"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.isSidechain) continue;
    const content = rec.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (rec.type === 'assistant' && b?.type === 'tool_use') {
        if (b.name === 'TaskCreate' || b.name === 'TaskUpdate') pending.set(b.id, { name: b.name, input: b.input ?? {} });
        else if (b.name === 'ExitPlanMode' && typeof b.input?.plan === 'string') plan = b.input.plan;
      } else if (rec.type === 'user' && b?.type === 'tool_result' && pending.has(b.tool_use_id)) {
        const call = pending.get(b.tool_use_id);
        pending.delete(b.tool_use_id);
        if (b.is_error) continue;
        if (call.name === 'TaskCreate') {
          const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
          const tid = rec.toolUseResult?.task?.id ?? text.match(/Task #(\w+)/)?.[1];
          if (!tid) continue;
          tasks.set(String(tid), {
            id: String(tid),
            subject: oneLine(call.input.subject).slice(0, 300),
            activeForm: oneLine(call.input.activeForm).slice(0, 300) || null,
            status: 'pending',
          });
        } else {
          const t = tasks.get(String(call.input.taskId));
          if (!t) continue;
          if (call.input.status === 'deleted') { tasks.delete(t.id); continue; }
          if (['pending', 'in_progress', 'completed'].includes(call.input.status)) t.status = call.input.status;
          if (typeof call.input.subject === 'string' && call.input.subject.trim()) t.subject = oneLine(call.input.subject).slice(0, 300);
          if (typeof call.input.activeForm === 'string') t.activeForm = oneLine(call.input.activeForm).slice(0, 300) || null;
        }
      }
    }
  }
  const value = { items: [...tasks.values()], plan };
  planCache.set(file, { key, value });
  return value;
}

/* ---------------- location ---------------- */

/* ---------------- which list a chat uses (v76) ---------------- */

/**
 * The list a chat uses: its project's, else an inherited one (`steps`, set
 * when it was branched or continued from another chat), else its own. Pure.
 */
export function listIdFor(id, entry) {
  if (entry?.project) return `${PROJECT_PREFIX}${entry.project}`;
  if (typeof entry?.steps === 'string' && isListId(entry.steps) && entry.steps !== id) return entry.steps;
  return id;
}

export function isListId(lid) {
  if (typeof lid !== 'string') return false;
  if (lid.startsWith(PROJECT_PREFIX)) {
    const p = lid.slice(PROJECT_PREFIX.length);
    return /^[^/\\\0]{1,120}$/.test(p) && !p.startsWith('.') && p.trim() === p;
  }
  return ID_RE.test(lid);
}

export async function stepsFor(id) {
  return listIdFor(id, await getSessionMeta(id));
}

const projectOf = (lid) => (lid.startsWith(PROJECT_PREFIX) ? lid.slice(PROJECT_PREFIX.length) : null);

/** Where a list's file lives: `{ kind, abs, rel }`. Project lists stay in app storage. */
async function locate(id) {
  if (projectOf(id) !== null) {
    return { kind: 'app', abs: path.join(TODOS_DIR, `${PROJECT_PREFIX}${encodeURIComponent(projectOf(id))}.md`), rel: null };
  }
  const meta = (await getSessionMeta(id)) ?? {};
  if (meta.todoFile) {
    const abs = resolveInWorkspace(meta.todoFile);
    if (abs) return { kind: 'workspace', abs, rel: meta.todoFile };
  }
  return { kind: 'app', abs: path.join(TODOS_DIR, `${id}.md`), rel: null };
}

async function readFileState(abs) {
  try {
    const [text, stat] = await Promise.all([fs.readFile(abs, 'utf8'), fs.stat(abs)]);
    return { exists: true, text, version: `${stat.mtimeMs}:${stat.size}` };
  } catch {
    return { exists: false, text: '', version: 'none' };
  }
}

async function writeAtomic(abs, text) {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.tmp`);
  await fs.writeFile(tmp, text);
  await fs.rename(tmp, abs);
}

/* Writes to one file are serialised so two quick edits can't interleave. */
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

/* ---------------- public API ---------------- */

export class Conflict extends Error {}

function shape(id, loc, parsed, claude, state, list = null) {
  return {
    sessionId: id,
    list,
    items: itemsOf(parsed),
    decisions: decisionsOf(parsed),   // v98
    notes: notesOf(parsed),           // v98
    claudePlan: claude,
    version: state.version,
    location: {
      kind: loc.kind,
      path: loc.kind === 'workspace' ? loc.rel : null,
      missing: loc.kind === 'workspace' && !state.exists,
    },
  };
}

/** Which list, of what kind, and how many chats use it. */
async function listInfo(id, lid) {
  const meta = await allSessionMeta();
  const shared = Object.entries(meta).filter(([k, e]) => !e.archived && listIdFor(k, e) === lid).length;
  return { id: lid, kind: projectOf(lid) !== null ? 'project' : lid === id ? 'own' : 'inherited',
    project: projectOf(lid), shared: Math.max(1, shared) };
}

const titleFor = async (lid) => (projectOf(lid) !== null ? projectOf(lid) : (await displayTitle(lid)) ?? 'Untitled chat');

export async function getTodos(id) {
  if (!ID_RE.test(id)) return null;
  const lid = await stepsFor(id);
  const loc = await locate(lid);
  let state = await readFileState(loc.abs);
  if (!state.exists && projectOf(lid) !== null) state = await importProjectSteps(lid, loc) ?? state;
  const claude = await deriveClaudePlan(id);
  return shape(id, loc, parseTodoFile(state.text), claude, state, await listInfo(id, lid));
}

/**
 * First open of a project's list: bring in each member chat's OPEN tasks,
 * once, oldest part first, each noting where it came from. The chats' own
 * files are not touched. Nothing to import → no file, so it runs again later.
 */
async function importProjectSteps(lid, loc) {
  const pid = projectOf(lid);
  const meta = await allSessionMeta();
  const members = Object.entries(meta).filter(([, e]) => e.project === pid)
    .sort(([, a], [, b]) => Number(Boolean(a.side)) - Number(Boolean(b.side)) || (a.part ?? 0) - (b.part ?? 0));
  const items = [];
  for (const [sid, e] of members) {
    const own = await locate(sid);
    const st = await readFileState(own.abs);
    if (!st.exists) continue;
    const from = e.side ? 'a one-off chat' : `Part ${e.part ?? '?'}`;
    for (const it of itemsOf(parseTodoFile(st.text))) {
      if (it.done) continue;
      items.push({ text: it.text, done: false, depth: it.depth, body: [it.body, `_From ${from}._`].filter(Boolean).join('\n\n') });
    }
  }
  if (!items.length) return null;
  return withLock(loc.abs, async () => {
    const state = await readFileState(loc.abs);
    if (state.exists) return state;
    const parsed = assignIds(replaceItems(parseTodoFile(''), items));
    await writeAtomic(loc.abs, serialiseTodoFile({ id: lid, title: pid, parsed, claude: undefined }));
    bumpRev();
    return readFileState(loc.abs);
  });
}

/* ---------------- read and change a list by id (v76; lib/steps-tools.js) ---------------- */

export async function readList(lid) {
  return (await readLists(lid))?.steps ?? null;
}

/** v98: all three lists — steps, decisions, heads-up. */
export async function readLists(lid) {
  if (!isListId(lid)) return null;
  const loc = await locate(lid);
  const state = await readFileState(loc.abs);
  return listsOf(parseTodoFile(state.text));
}

/**
 * Apply `fn(items) -> items` to a list under its lock, against a fresh read.
 * `fn` may throw to refuse; nothing is written then.
 */
export async function mutateList(lid, fn) {
  return (await mutateSection(lid, 'steps', fn)).steps;
}

/**
 * v98: the same for one section — 'steps', 'decisions' or 'notes'. Returns all
 * three lists as written. `fn` may return null to refuse quietly (nothing written,
 * null returned).
 */
export async function mutateSection(lid, section, fn) {
  if (!isListId(lid)) throw new Error('No such steps list.');
  const loc = await locate(lid);
  return withLock(loc.abs, async () => {
    const state = await readFileState(loc.abs);
    const parsed = parseTodoFile(state.text);
    const next = fn(listsOf(parsed)[section]);
    if (next === null) return null;
    const updated = assignIds(withSection(parsed, section, next));
    const own = projectOf(lid) === null && !(await getSessionMeta(lid))?.steps;
    const claude = own ? await deriveClaudePlan(lid) : undefined;
    await commit(lid, loc, updated, claude, state);
    bumpRev();
    return listsOf(updated);
  });
}

/** The user answers or reopens a decision (POST /api/lists/:lid/decisions/:did). Null: no such list or decision. */
export async function decideAction(lid, did, body) {
  if (!isListId(lid)) return null;
  return mutateSection(lid, 'decisions', (items) => applyDecision(items, did, body ?? {}));
}

/** The user's "Got it" on a heads-up (POST /api/lists/:lid/notes/:nid). */
export async function noteAction(lid, nid, body) {
  if (!isListId(lid)) return null;
  return mutateSection(lid, 'notes', (items) => applyNoteSeen(items, nid, body?.seen ?? true));
}

/** Append one list's steps, decisions and notes to another (a project merge). */
export async function appendLists(fromLid, toLid) {
  const src = await readLists(fromLid);
  if (!src) return;
  const fresh = (x) => ({ ...x, key: null, id: null });
  if (src.steps.length) await mutateSection(toLid, 'steps', (cur) => [...cur, ...src.steps.map(fresh)]);
  if (src.decisions.length) await mutateSection(toLid, 'decisions', (cur) => [...cur, ...src.decisions.map(fresh)]);
  if (src.notes.length) await mutateSection(toLid, 'notes', (cur) => [...cur, ...src.notes.map(fresh)]);
}

/**
 * Write a file's content, unless that would change nothing but `updated`.
 * Returns the fresh state.
 */
async function commit(id, loc, parsed, claude, state) {
  assignIds(parsed);
  const title = await titleFor(id);
  const prevUpdated = state.text.match(/^updated: (.+)$/m)?.[1];
  if (state.exists && prevUpdated
    && serialiseTodoFile({ id, title, parsed, claude, updated: prevUpdated }) === state.text) return state;
  await writeAtomic(loc.abs, serialiseTodoFile({ id, title, parsed, claude }));
  return readFileState(loc.abs);
}

/**
 * Replace My tasks. `baseVersion` must match the file as last read — an edit
 * made in Obsidian since then raises Conflict (409) instead of being lost.
 */
export async function putTodos(id, { items, baseVersion } = {}) {
  if (!ID_RE.test(id) || !Array.isArray(items)) return null;
  const lid = await stepsFor(id);
  const loc = await locate(lid);
  const info = await listInfo(id, lid);
  return withLock(loc.abs, async () => {
    const state = await readFileState(loc.abs);
    if (baseVersion !== undefined && baseVersion !== state.version) throw new Conflict('Steps changed elsewhere');
    const prev = parseTodoFile(state.text);
    const parsed = replaceItems(prev, humanEdits(itemsOf(prev), items));
    const claude = await deriveClaudePlan(id);
    const fileClaude = lid === id ? claude : undefined;
    // Nothing to keep and nothing there yet: don't create an empty file.
    if (!state.exists && !itemsOf(parsed).length && !(fileClaude?.items.length)) return shape(id, loc, parsed, claude, state, info);
    const fresh = await commit(lid, loc, parsed, fileClaude, state);
    bumpRev();
    return shape(id, loc, parseTodoFile(fresh.text), claude, fresh, info);
  });
}

/**
 * What a human edit means for the marks (pure). Ticking a step, or editing
 * it, clears its "changed" mark; "done by Claude" survives only while it stays
 * done, and a step the human ticks is theirs.
 */
export function humanEdits(before, items) {
  const prev = new Map(before.filter((b) => b.id).map((b) => [b.id, b]));
  return items.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const p = raw.id ? prev.get(raw.id) : null;
    const it = { ...raw };
    const edited = p && ((typeof it.body === 'string' && it.body !== p.body) || it.text !== p.text);
    if (it.done || edited) it.changed = null;
    else if (p && !('changed' in raw)) it.changed = p.changed;
    it.by = it.done && p?.done && p.by ? p.by : null;
    return it;
  });
}

/**
 * Rewrite only the Claude's plan section. Called at the end of each turn.
 * Creates no file for a chat that has neither human tasks nor Claude tasks.
 */
export async function refreshClaudePlan(id) {
  if (!ID_RE.test(id)) return;
  if ((await stepsFor(id)) !== id) return;   // a shared list has no per-chat plan section
  const loc = await locate(id);
  await withLock(loc.abs, async () => {
    const state = await readFileState(loc.abs);
    const claude = await deriveClaudePlan(id);
    if (!state.exists && (loc.kind === 'workspace' || !claude.items.length)) return;
    const fresh = await commit(id, loc, parseTodoFile(state.text), claude, state);
    if (fresh !== state) bumpRev();
  });
}

const sameTask = (a, b) => a.text.replace(/\s+/g, ' ').trim() === b.text.replace(/\s+/g, ' ').trim();

/**
 * Copy or move tasks between chats, matched by text rather than position so
 * a concurrent edit can't redirect the operation. Target first, then source:
 * a failure part-way can duplicate a task but never lose one. A task already
 * open in the target is not added twice, so a retried migrate is harmless.
 */
export async function transferTodos({ from, to, items, mode }) {
  if (!ID_RE.test(from) || !ID_RE.test(to) || from === to || !Array.isArray(items)) return null;
  if (mode !== 'copy' && mode !== 'move') return null;
  const wanted = items.map(cleanItem).filter(Boolean);
  if (!wanted.length) return null;

  const tLoc = await locate(to);
  await withLock(tLoc.abs, async () => {
    const state = await readFileState(tLoc.abs);
    const parsed = parseTodoFile(state.text);
    const have = itemsOf(parsed);
    const add = wanted.filter((w) => !have.some((h) => !h.done && sameTask(h, w)));
    if (!add.length) return;
    const next = replaceItems(parsed, [...have, ...add.map((w) => ({ ...w, key: null, done: false }))]);
    await commit(to, tLoc, next, await deriveClaudePlan(to), state);
  });

  if (mode === 'move') {
    const fLoc = await locate(from);
    await withLock(fLoc.abs, async () => {
      const state = await readFileState(fLoc.abs);
      if (!state.exists) return;
      const parsed = parseTodoFile(state.text);
      const left = itemsOf(parsed);
      for (const w of wanted) {
        const i = left.findIndex((h) => sameTask(h, w) && h.done === w.done);
        if (i !== -1) left.splice(i, 1);
      }
      await commit(from, fLoc, replaceItems(parsed, left), await deriveClaudePlan(from), state);
    });
  }
  bumpRev();
  return { from: await getTodos(from), to: await getTodos(to) };
}

function slugify(s) {
  return String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || 'chat';
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

/**
 * Move a chat's task file into a workspace folder, or back to app storage
 * (`folder: null`). The file is renamed once, on the way in, from the chat's
 * title at that moment, and never follows later renames — links to it stay
 * valid. Moving out of the workspace removes the workspace copy; this explicit action
 * is the only thing that ever deletes one.
 */
export async function setTodoLocation(id, folder) {
  if (!ID_RE.test(id)) return null;
  // v76: a shared list (project or inherited) stays in app storage for now.
  if ((await stepsFor(id)) !== id) throw new Error('This chat shares its steps; shared lists stay in app storage for now.');
  const from = await locate(id);
  const state = await readFileState(from.abs);
  let target;
  if (folder === null || folder === '') {
    target = { kind: 'app', abs: path.join(TODOS_DIR, `${id}.md`), rel: null };
  } else {
    const dir = resolveInWorkspace(String(folder));
    if (!dir || dir === WORKSPACE_DIR) throw new Error('Choose a folder inside the workspace.');
    let st;
    try { st = await fs.stat(dir); } catch { throw new Error('That folder does not exist.'); }
    if (!st.isDirectory()) throw new Error('That is not a folder.');
    if (from.kind === 'workspace' && path.dirname(from.abs) === dir) return getTodos(id);
    const base = `${GENERATED_PREFIX}chat-tasks--${slugify(await displayTitle(id))}`;
    let abs = path.join(dir, `${base}.md`);
    for (let n = 1; await exists(abs); n += 1) abs = path.join(dir, `${base}-${n}.md`);
    target = { kind: 'workspace', abs, rel: toWorkspaceRelative(abs) };
  }
  if (target.abs === from.abs) return getTodos(id);

  const parsed = parseTodoFile(state.text);
  await writeAtomic(target.abs, serialiseTodoFile({
    id, title: (await displayTitle(id)) ?? 'Untitled chat', parsed, claude: await deriveClaudePlan(id),
  }));
  await setSessionMeta(id, { todoFile: target.rel ?? '' });
  if (state.exists) await fs.unlink(from.abs).catch(() => {});
  bumpRev();
  return getTodos(id);
}

/* ---------------- counts for the chat list ---------------- */

const countCache = new Map();   // abs -> { key, sum }

/** v98: what's waiting in one file — open steps, open decisions (whole), unseen heads-up. */
async function summaryOf(abs) {
  let stat;
  try { stat = await fs.stat(abs); } catch { return null; }
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = countCache.get(abs);
  if (hit && hit.key === key) return hit.sum;
  let sum = { open: 0, decisions: [], notes: 0 };
  try {
    const lists = listsOf(parseTodoFile(await fs.readFile(abs, 'utf8')));
    sum = { open: lists.steps.filter((i) => !i.done).length,
      decisions: lists.decisions.filter((d) => !d.decided),
      notes: lists.notes.filter((n) => !n.seen).length };
  } catch { /* unreadable counts as none */ }
  countCache.set(abs, { key, sum });
  return sum;
}

/** Every list file: `[listId, abs]`, app storage then workspace-saved chat lists. */
async function listFiles(meta) {
  const out = [];
  let names = [];
  try { names = await fs.readdir(TODOS_DIR); } catch { /* none yet */ }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    let id = name.slice(0, -3);
    if (id.startsWith(PROJECT_PREFIX)) {
      try { id = PROJECT_PREFIX + decodeURIComponent(id.slice(PROJECT_PREFIX.length)); } catch { continue; }
      if (!isListId(id)) continue;
    } else if (!ID_RE.test(id) || meta[id]?.todoFile) continue;
    out.push([id, path.join(TODOS_DIR, name)]);
  }
  for (const [id, m] of Object.entries(meta)) {
    if (!m?.todoFile) continue;
    const abs = resolveInWorkspace(m.todoFile);
    if (abs) out.push([id, abs]);
  }
  return out;
}

/** v98: per list id, `{ open, decisions, notes }` counts (only lists with something waiting). */
export async function listSummaries(meta) {
  const out = new Map();
  for (const [id, abs] of await listFiles(meta)) {
    const sum = await summaryOf(abs);
    if (sum && (sum.open || sum.decisions.length || sum.notes)) out.set(id, sum);
  }
  return out;
}

/**
 * v98: open decisions across every list, for the Inbox. A list nobody uses any
 * more (no live chat maps to it) is left out, so a removed project's file in
 * app storage doesn't nag.
 */
export async function openDecisions(meta) {
  const used = new Set(Object.entries(meta).filter(([, e]) => !e?.archived).map(([k, e]) => listIdFor(k, e)));
  const out = [];
  for (const [lid, sum] of await listSummaries(meta)) {
    if (projectOf(lid) !== null ? !used.has(lid) : meta[lid]?.archived) continue;
    for (const d of sum.decisions) out.push({ ...d, list: lid, project: projectOf(lid) });
  }
  return out;
}

/**
 * v76: keyed by LIST id — the caller maps a chat to its list (listIdFor).
 * Open human tasks per chat, for the badges. One directory read plus one stat
 * per file; parses only files whose mtime or size moved. Claude's plan is not
 * counted — the badge means "you still have something to do here".
 */
export async function openTodoCounts(meta) {
  const out = new Map();
  for (const [id, sum] of await listSummaries(meta)) if (sum.open) out.set(id, sum.open);
  return out;
}
