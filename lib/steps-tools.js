import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { stepsFor, readLists, mutateSection, NOTE_KINDS } from './todos.js';

/*
 * v76: Claude's side of Steps — the build runbook the user and Claude share
 * (lib/todos.js). An in-process MCP server, one per app session, so Claude can
 * read the list and amend the steps the user hasn't done yet. The rule the tools
 * enforce: a done step never changes. Only the user unticks.
 *
 * The operations are pure functions over the item list (exported for
 * tools/test-steps.js); each throws StepError to refuse, and the message goes
 * back to Claude as a tool error it can read and relay.
 */

export class StepError extends Error {}

const MAX_TITLE = 500;
const MAX_BODY = 8000;

function cleanStep(s) {
  const title = String(s?.title ?? '').replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
  if (!title) throw new StepError('Every step needs a title.');
  const body = typeof s?.body === 'string' ? s.body.replace(/\r\n?/g, '\n').replace(/\s+$/, '').slice(0, MAX_BODY) : '';
  return { title, body };
}

function find(items, id, what = 'step') {
  const i = items.findIndex((x) => x.id === id);
  if (i === -1) throw new StepError(`No ${what} with id "${id}". Read the steps again for current ids.`);
  return i;
}

const lastDoneIndex = (items) => items.reduce((n, x, i) => (x.done ? i : n), -1);
const doneRefusal = (items, i) => new StepError(
  `Step ${i + 1} ("${items[i].text}") is done. Done steps can't change; only the user can untick one.`,
);

/** Add steps after `after` (an id), or at the end. Never above a done step. */
export function opAdd(items, { after = null, steps }) {
  if (!Array.isArray(steps) || !steps.length) throw new StepError('Give at least one step.');
  const fresh = steps.map(cleanStep).map(({ title, body }) => ({ text: title, body, done: false, depth: 0, changed: 'new', by: null }));
  let at = items.length;
  if (after) at = find(items, after) + 1;
  if (at <= lastDoneIndex(items)) {
    throw new StepError('New steps must go after the last done step — add them later in the list.');
  }
  return [...items.slice(0, at), ...fresh, ...items.slice(at)];
}

/** Change a step that isn't done. */
export function opUpdate(items, { id, title, body }) {
  const i = find(items, id);
  if (items[i].done) throw doneRefusal(items, i);
  const cur = items[i];
  const next = { ...cur };
  if (typeof title === 'string') next.text = cleanStep({ title }).title;
  if (typeof body === 'string') next.body = cleanStep({ title: 'x', body }).body;
  if (next.text === cur.text && next.body === cur.body) return items;
  next.changed = cur.changed === 'new' ? 'new' : 'edit';
  return items.map((x, k) => (k === i ? next : x));
}

/**
 * Replace every step that isn't done, in one go — for a plan the fix has
 * reshuffled. Done steps stay, in order, first. A step given with the id of a
 * pending step keeps that id (and is marked changed only if it differs); a
 * step without one is new. Naming a done step's id is refused.
 */
export function opReplacePending(items, { steps }) {
  if (!Array.isArray(steps)) throw new StepError('Give the full list of remaining steps.');
  const pending = new Map(items.filter((x) => !x.done && x.id).map((x) => [x.id, x]));
  const used = new Set();
  const rest = steps.map((s) => {
    const { title, body } = cleanStep(s);
    if (s?.id) {
      const done = items.findIndex((x) => x.id === s.id && x.done);
      if (done !== -1) throw doneRefusal(items, done);
      const old = pending.get(s.id);
      if (old && !used.has(s.id)) {
        used.add(s.id);
        const same = old.text === title && (old.body ?? '') === body;
        return { ...old, text: title, body, changed: same ? old.changed : (old.changed === 'new' ? 'new' : 'edit') };
      }
    }
    return { text: title, body, done: false, depth: 0, changed: 'new', by: null };
  });
  return [...items.filter((x) => x.done), ...rest];
}

export function opRemove(items, { id }) {
  const i = find(items, id);
  if (items[i].done) throw doneRefusal(items, i);
  return items.filter((_, k) => k !== i);
}

/** Claude did this step itself (ran the command, made the edit). */
export function opDone(items, { id }) {
  const i = find(items, id);
  if (items[i].done) return items;
  return items.map((x, k) => (k === i ? { ...x, done: true, by: 'claude', changed: null } : x));
}

/** The list as Claude reads it: numbered, with ids, marks and bodies. */
export function formatSteps(items, label) {
  if (!items.length) return `${label}: no steps yet.`;
  const done = items.filter((x) => x.done).length;
  const next = items.findIndex((x) => !x.done);
  const head = `${label}: ${done} of ${items.length} done.`
    + (next === -1 ? ' All done.' : ` Next: step ${next + 1} (id ${items[next].id}).`);
  const lines = items.map((x, i) => {
    const mark = x.done ? `[x] done by ${x.by === 'claude' ? 'Claude' : 'the user'}` : '[ ]';
    const tag = x.changed ? ` (${x.changed === 'new' ? 'new' : 'changed'}, not yet seen by the user)` : '';
    const body = x.body ? `\n${x.body.split('\n').map((l) => `   ${l}`).join('\n')}` : '';
    return `${i + 1}. ${mark} ${x.text} — id ${x.id}${tag}${body}`;
  });
  return [head, '', ...lines].join('\n');
}

/* ---------------- decisions (v98) ---------------- */

const MAX_OPTION = 300;

function cleanDecision(d) {
  const question = String(d?.question ?? '').replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
  if (!question) throw new StepError('A decision needs a question.');
  const options = (Array.isArray(d?.options) ? d.options : []).map((o) => ({
    label: String(o?.label ?? '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 120),
    description: String(o?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_OPTION),
    recommended: Boolean(o?.recommended),
  })).filter((o) => o.label);
  if (options.length < 2 || options.length > 4) throw new StepError('A decision needs 2 to 4 options.');
  if (options.filter((o) => o.recommended).length > 1) throw new StepError('Recommend at most one option.');
  // The recommended option goes first, as the user reads them.
  options.sort((a, b) => Number(b.recommended) - Number(a.recommended));
  const context = typeof d?.context === 'string' ? d.context.replace(/\r\n?/g, '\n').replace(/\s+$/, '').slice(0, MAX_BODY) : '';
  const blocks = typeof d?.blocks === 'string' ? d.blocks.replace(/\s+/g, ' ').trim().slice(0, MAX_OPTION) : '';
  return { question, options, context, blocks };
}

const decidedRefusal = (d) => new StepError(
  `"${d.question}" is decided ("${d.answer}"). Decided items can't change; only the user can reopen one (Reopen on its card in the Steps pane). To change course, ask them to reopen it, or add a new decision.`,
);

export function opDecideAdd(items, args) {
  const d = cleanDecision(args);
  return [...items, { ...d, decided: false, answer: '', note: '', changed: 'new', from: args.from ?? null }];
}

export function opDecideUpdate(items, { id, ...rest }) {
  const i = find(items, id, 'decision');
  if (items[i].decided) throw decidedRefusal(items[i]);
  const cur = items[i];
  const merged = cleanDecision({ question: cur.question, options: cur.options, context: cur.context, blocks: cur.blocks,
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) });
  const next = { ...cur, ...merged };
  next.changed = cur.changed === 'new' ? 'new' : 'edit';
  return items.map((x, k) => (k === i ? next : x));
}

export function opDecideWithdraw(items, { id }) {
  const i = find(items, id, 'decision');
  if (items[i].decided) throw decidedRefusal(items[i]);
  return items.filter((_, k) => k !== i);
}

/* ---------------- heads-up (v98) ---------------- */

export function opNoteAdd(items, { title, detail, kind }) {
  const t = String(title ?? '').replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
  if (!t) throw new StepError('A heads-up needs a title.');
  if (!NOTE_KINDS.includes(kind)) throw new StepError(`Kind must be one of: ${NOTE_KINDS.join(', ')}.`);
  const body = typeof detail === 'string' ? detail.replace(/\r\n?/g, '\n').replace(/\s+$/, '').slice(0, MAX_BODY) : '';
  return [...items, { title: t, detail: body, kind, seen: false, changed: 'new' }];
}

export function opNoteRetract(items, { id }) {
  find(items, id, 'heads-up');
  return items.filter((x) => x.id !== id);
}

/** All three lists as Claude reads them. */
export function formatAll({ steps = [], decisions = [], notes = [] }, label) {
  const out = [formatSteps(steps, label)];
  const open = decisions.filter((d) => !d.decided).length;
  if (decisions.length) {
    out.push('', `Decisions: ${open} waiting on the user, ${decisions.length - open} decided.`);
    for (const d of decisions) {
      const tag = d.changed && !d.decided ? ' (new, not yet seen by the user)' : '';
      const fresh = d.unheard ? ' (answered since you last heard)' : '';
      out.push(`- ${d.decided ? `[decided: ${d.answer}${d.note ? ` — note: ${d.note}` : ''}]` : '[open]'} ${d.question} — id ${d.id}${tag}${fresh}`);
      if (!d.decided) for (const o of d.options) out.push(`   · ${o.label}${o.recommended ? ' (recommended)' : ''}${o.description ? ` — ${o.description}` : ''}`);
    }
  } else out.push('', 'Decisions: none.');
  if (notes.length) {
    const unseen = notes.filter((n) => !n.seen).length;
    out.push('', `Heads-up: ${notes.length} (${unseen} not yet acknowledged).`);
    for (const n of notes) out.push(`- [${n.kind}${n.seen ? ', seen' : ''}] ${n.title} — id ${n.id}`);
  } else out.push('', 'Heads-up: none.');
  return out.join('\n');
}

const STEP_SHAPE = { title: z.string().describe('What to do, short — shown as the step heading'),
  body: z.string().optional().describe('Markdown details: commands in fenced code blocks, expected output, notes') };

const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

/**
 * The MCP server for one session. `sessionIdOf()` is read at call time: a new
 * chat learns its id (and maybe its project) only once it has started.
 */
export function stepsServer(sessionIdOf) {
  const listOf = async () => {
    const sid = sessionIdOf();
    if (!sid) throw new StepError('This chat has not started yet; try again after your first reply.');
    const lid = await stepsFor(sid);
    const label = lid.startsWith('project--') ? `Steps for project ${lid.slice(9)}`
      : lid === sid ? 'Steps for this chat' : 'Steps shared with the chat this one came from';
    return { lid, label };
  };
  const run = (op, section = 'steps') => async (args) => {
    try {
      const { lid, label } = await listOf();
      const lists = await mutateSection(lid, section, (cur) => op(cur, args));
      return ok(`Saved. ${formatAll(lists, label)}`);
    } catch (err) {
      return fail(err instanceof StepError ? err.message : `Steps could not be saved: ${err?.message ?? err}`);
    }
  };
  return createSdkMcpServer({
    name: 'steps',
    version: '1.0.0',
    alwaysLoad: true,
    instructions: 'Steps is the build runbook the user works through, shared by every chat in the project. '
      + 'The user ticks steps off as they go. Read it before giving them further instructions. '
      + 'Done steps never change. Beside it: Decisions (choices only the user can make) and Heads-up '
      + '(things they should know). Decided items never change.',
    tools: [
      tool('read', 'Read the Steps list: every step with its number, id, whether the user (or you) has done it, '
        + 'what changed, and the full Markdown body. The next step is the first not done. '
        + 'Also lists Decisions (open, or decided with the user\'s answer) and Heads-up items.', {},
      async () => {
        try {
          const { lid, label } = await listOf();
          return ok(formatAll((await readLists(lid)) ?? {}, label));
        } catch (err) {
          return fail(err?.message ?? String(err));
        }
      }),
      tool('add', 'Add steps for the user to work through, after the step with id `after` (or at the end). '
        + 'Use this whenever the user has to run commands or do something themselves.', {
        after: z.string().optional().describe('Id of the step to insert after; omit to append'),
        steps: z.array(z.object(STEP_SHAPE)).min(1),
      }, run(opAdd)),
      tool('update', 'Change the title and/or body of a step that is not done.', {
        id: z.string(), title: z.string().optional(), body: z.string().optional(),
      }, run(opUpdate)),
      tool('replace_pending', 'Replace ALL steps that are not done with this list, in order — for when a fix changes '
        + 'what comes next. Keep a step\'s id to keep it (it is marked changed only if you changed it); omit the id '
        + 'for a new step. Done steps are kept as they are.', {
        steps: z.array(z.object({ id: z.string().optional(), ...STEP_SHAPE })),
      }, run(opReplacePending)),
      tool('remove', 'Remove a step that is not done.', { id: z.string() }, run(opRemove)),
      tool('done', 'Mark a step done that YOU did yourself (you ran the command or made the change). '
        + 'Never for a step the user has to do.', { id: z.string() }, run(opDone)),
      tool('decide_add', 'Ask the user for a decision they can make in their own time, while you carry on with other work. '
        + 'It shows in their Steps pane and Inbox with the options as buttons. Give 2–4 options, each with its '
        + 'trade-off; mark at most one recommended (it is shown first). Say in your reply that it is waiting. '
        + 'If you cannot continue at all without the answer, use AskUserQuestion instead.', {
        question: z.string().describe('The decision, as a short question'),
        context: z.string().optional().describe('Markdown: why it matters, what you found, your basis'),
        options: z.array(z.object({
          label: z.string().describe('Short option name'),
          description: z.string().optional().describe('The trade-off, one line'),
          recommended: z.boolean().optional(),
        })).min(2).max(4),
        blocks: z.string().optional().describe('What waits on this decision'),
      }, async (args) => run(opDecideAdd, 'decisions')({ ...args, from: sessionIdOf() })),
      tool('decide_update', 'Change a decision the user has not made yet (question, context, options or blocks).', {
        id: z.string(), question: z.string().optional(), context: z.string().optional(),
        options: z.array(z.object({ label: z.string(), description: z.string().optional(), recommended: z.boolean().optional() }))
          .min(2).max(4).optional(),
        blocks: z.string().optional(),
      }, run(opDecideUpdate, 'decisions')),
      tool('decide_withdraw', 'Remove a decision the user has not made yet, because it is no longer needed.',
        { id: z.string() }, run(opDecideWithdraw, 'decisions')),
      tool('note_add', 'Add a Heads-up: something the user should know that changes what they would do or would surprise them. '
        + 'Kinds: unverified (you inferred it, not checked), risk, side-effect, limit. Nothing they must do — that is a step. '
        + 'Do not repeat one that is already there.', {
        title: z.string().describe('One line'),
        detail: z.string().optional().describe('Markdown detail'),
        kind: z.enum(NOTE_KINDS),
      }, run(opNoteAdd, 'notes')),
      tool('note_retract', 'Remove a Heads-up that turned out wrong or no longer applies.',
        { id: z.string() }, run(opNoteRetract, 'notes')),
    ],
  });
}

/*
 * Appended to Claude Code's own system prompt for app chats (lib/runs.js).
 * Short on purpose: the tools' own descriptions carry the detail.
 */
export const STEPS_PROMPT = `
# Steps (the build runbook)
This chat has a Steps list (tools mcp__steps__*), shown to the user beside the chat and shared by every chat in the same project. They tick steps off as they work through them, often across several chats.
- When the user has to run commands or do things themselves, put them in Steps (mcp__steps__add, or mcp__steps__replace_pending) with commands in fenced code blocks, then tell them briefly — e.g. "Added 5 steps — start at step 3". Don't repeat them all in chat.
- Read Steps (mcp__steps__read) before giving further instructions, so you know what they have done.
- When the user reports an error while working through Steps, put the fix in Steps too: add the fix commands as steps right after the last done step (mcp__steps__add with "after" = that step's id), so they tick them off and carry on with the original steps. If the fix changes later steps, amend those as well (mcp__steps__update or mcp__steps__replace_pending). Then reply briefly: "Steps updated — continue from step N", naming what changed. Explain the cause in chat; keep the commands in Steps.
- Never try to change a done step; if one was wrong, add a corrective step after it. Messages from the user may end with a [Steps: …] line saying what they ticked since your last reply.

# Decisions and Heads-up
The same pane has two more lists, shared the same way.
- Whenever a choice is the user's to make (you would otherwise lay out options and ask them to pick), put it in Decisions with mcp__steps__decide_add, not only in prose: 2–4 options with trade-offs, recommended first. Keep working on whatever doesn't depend on it, and name it briefly in your reply ("1 decision waiting: …"). Use AskUserQuestion only when you cannot go on at all without the answer. Their answers arrive in the [Steps: …] line ("Decided: …") or in a message. A decided item never changes; if they want it changed, they can tap Reopen on its card in the Steps pane.
- Whenever you flag something the user should know but needn't act on (an inference you haven't verified, a risk, a side effect, a limit), also add it as a Heads-up with mcp__steps__note_add. Anything they must do is a step instead, and what they told you isn't news to them. Don't repeat one already there; retract it (note_retract) once it is resolved or wrong.
`;
