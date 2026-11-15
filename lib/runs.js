import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

import {
  CLAUDE_BIN,
  WORKSPACE_DIR,
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  ALLOWED_MCP_SERVERS,
  ALLOWED_BUILTIN_TOOLS,
  EXTRA_DIRS,
  EFFORT_LEVELS,
  RUN_TTL_MS,
  MAX_BUFFERED_EVENTS,
  MAX_RUNS,
  MAX_BUDGET_USD,
  FALLBACK_MODEL,
  PERMISSION_TIMEOUT_MS,
  PROMPT_FOR_MCP,
  SESSION_IDLE_MS,
  MAX_LIVE_SESSIONS,
} from '../config.js';
import { writeSseEvent } from './http.js';
import { announce } from './uistate.js';
import { setSessionMeta, sessionTitle } from './sessions.js';
import { sendPush } from './push.js';
import { maybeAutoTitle } from './titles.js';
import { refreshClaudePlan } from './todos.js';
import { stepsServer, STEPS_PROMPT } from './steps-tools.js';

/**
 * One turn of a conversation.
 *
 * Every emitted event carries a monotonic sequence number and is retained in
 * `events`. That buffer is the whole reason a locked phone doesn't lose a
 * response: the turn keeps running server-side, and a reconnecting client
 * replays from its last seen sequence via the SSE `Last-Event-ID` header.
 */
class Run {
  constructor({ sessionId = null, model = null, permissionMode, effort = null, background = false }) {
    this.id = crypto.randomUUID();
    // A background run carries a background agent's traffic and, if Claude
    // follows up on its own once the agent finishes, that follow-up. It is
    // `promoted` to the session's current turn when the follow-up starts.
    this.background = background;
    this.promoted = false;
    this.sessionId = sessionId;
    this.model = model;
    this.permissionMode = permissionMode;
    this.effort = effort;
    this.events = [];
    this.seq = 0;
    this.subscribers = new Set();
    this.done = false;
    this.truncated = false;
    this.exitCode = null;
    this.stderr = '';
    this.startedAt = Date.now();
    this.finishedAt = null;
    this.cleanupTimer = null;
    this.session = null;
  }

  emit(type, data) {
    if (this.events.length >= MAX_BUFFERED_EVENTS) {
      // Pathological run. Stop retaining history rather than growing without
      // bound; live subscribers still receive everything.
      if (!this.truncated) {
        this.truncated = true;
        const notice = {
          seq: ++this.seq,
          type: 'notice',
          data: { message: 'Event buffer full; replay history truncated.' },
        };
        this.events.push(notice);
        this.broadcast(notice);
      }
      const ev = { seq: ++this.seq, type, data };
      this.broadcast(ev);
      return ev;
    }
    const ev = { seq: ++this.seq, type, data };
    this.events.push(ev);
    this.broadcast(ev);
    // v99: other devices learn a turn ended or now waits on you without polling.
    if (SYNC_TYPES.has(type) && this.sessionId) announce('turn', { id: this.sessionId, type });
    return ev;
  }

  broadcast(ev) {
    for (const res of this.subscribers) writeSseEvent(res, ev);
  }

  finish({ exitCode = 0, error = null, backgroundRunId = null } = {}) {
    if (this.done) return;
    this.done = true;
    this.exitCode = exitCode;
    this.finishedAt = Date.now();
    this.emit('done', {
      exitCode,
      signal: null,
      sessionId: this.sessionId,
      stderr: error ? String(error).slice(-4000) : '',
      // Set when an agent is still running: the run carrying it from here, so
      // the client can attach without polling.
      backgroundRunId,
    });
    for (const res of this.subscribers) res.end();
    this.subscribers.clear();
    this.cleanupTimer = setTimeout(() => runs.delete(this.id), RUN_TTL_MS);
    this.cleanupTimer.unref?.();
  }

  summary() {
    return {
      runId: this.id,
      sessionId: this.sessionId,
      model: this.model,
      permissionMode: this.permissionMode,
      done: this.done,
      exitCode: this.exitCode,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      lastSeq: this.seq,
      truncated: this.truncated,
      background: this.background,
      promoted: this.promoted,
    };
  }
}

const runs = new Map();
const SYNC_TYPES = new Set(['done', 'permission', 'permission_decided']);

/**
 * A live conversation.
 *
 * The old design spawned `claude -p --resume` per message, which reloaded the
 * whole transcript and re-warmed the prompt cache every time — the 1-3s pause
 * before each reply. One `query()` now spans the conversation: messages are
 * pushed onto `inbox` and the generator stays open between turns.
 *
 * That is also what makes steering possible. A message sent while a turn is in
 * flight is appended to the same queue rather than starting a second process,
 * so Claude picks it up mid-run.
 */
class Session {
  constructor({ sessionId, model, permissionMode, effort, agent }) {
    this.sessionId = sessionId ?? null;
    this.model = model ?? null;
    this.permissionMode = permissionMode;
    this.effort = effort ?? null;
    this.agent = agent ?? null;
    this.inbox = [];          // queued user messages awaiting the generator
    this.waiter = null;       // resolve fn when the generator is idle
    this.closed = false;
    this.currentRun = null;
    this.queue = [];          // runs waiting for their turn to become current
    this.handle = null;       // the SDK Query object
    this.pump = null;
    this.pending = new Map(); // requestId -> { resolve, timer, run }
    this.alwaysAllow = new Set(); // tool names approved for the rest of this chat
    this.lastUsedAt = Date.now();
    // Background agents. Membership comes from `background_tasks_changed`
    // (a level signal: replace, never pair edges); the tool_use id that ties a
    // task to its Agent call is joined from `task_started`, because the level
    // signal carries task ids only.
    this.bgTasks = new Map();     // task_id -> { description, type }
    this.taskTools = new Map();   // task_id -> tool_use_id
    this.bgToolUseIds = new Set(); // tool_use ids of backgrounded tasks
    this.bgRun = null;            // the run carrying background traffic
    this.bgGrace = null;
    this.turnPush = null;          // pending "Claude replied" push, see scheduleTurnPush
  }

  /**
   * Is anything actually happening on this conversation right now? A running
   * background agent counts: reaping the session would kill it mid-task.
   */
  get busy() {
    return Boolean((this.currentRun && !this.currentRun.done) || this.queue.length
      || this.pending.size || this.bgTasks.size || (this.bgRun && !this.bgRun.done));
  }

  /** End the underlying process. The transcript survives; only speed is lost. */
  async shutdown(reason = 'Session closed.') {
    this.flushPending(reason);
    try {
      await this.handle?.interrupt?.();
    } catch {
      // Already gone — closing the input generator below is what matters.
    }
    this.close();
    if (this.sessionId) sessions.delete(this.sessionId);
  }

  /**
   * Ask the phone whether a tool may run.
   *
   * Returns the SDK's decision shape. The request is emitted as an ordinary
   * buffered event, so a phone that was locked when the prompt fired replays it
   * on reconnect and can still answer — which is why the timeout is generous
   * rather than a few seconds.
   */
  ask(toolName, input) {
    // A background agent can ask while no foreground turn is open; its prompt
    // belongs on the background run rather than being denied outright.
    const fg = this.currentRun && !this.currentRun.done ? this.currentRun : null;
    const run = fg ?? (this.bgRun && !this.bgRun.done ? this.bgRun
      : this.bgTasks.size ? ensureBgRun(this) : null);
    if (!run) {
      return Promise.resolve({ behavior: 'deny', message: 'No active turn to ask.' });
    }
    if (this.alwaysAllow.has(toolName)) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }

    const requestId = crypto.randomUUID();
    const questions = parseQuestions(toolName, input);
    // First question, for the notification and for clients that predate `questions`.
    const question = questions?.[0] ?? null;
    const plan = parsePlan(toolName, input);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.pending.delete(requestId);
        run.emit('permission_decided', { requestId, decision: 'timeout' });
        resolve({ behavior: 'deny', message: 'No answer from the phone in time.' });
      }, PERMISSION_TIMEOUT_MS);
      timer.unref?.();

      this.pending.set(requestId, {
        resolve, timer, run, toolName, input, question, questions, plan,
        createdAt: Date.now(), expiresAt: Date.now() + PERMISSION_TIMEOUT_MS,   // v74: for the Inbox
      });
      notifyIfUnwatched(run, question
        ? {
          type: 'question',
          title: questions.length > 1 ? `Claude has ${questions.length} questions` : 'Claude has a question',
          prefix: 'Question — ',
          body: question.question,
          tag: `ask-${requestId}`,
        }
        : plan != null ? {
          type: 'permission',
          title: 'Plan ready for review',
          prefix: 'Review plan — ',
          body: planTitle(plan),
          tag: `perm-${requestId}`,
        } : {
          type: 'permission',
          title: 'Permission needed',
          prefix: 'Approve — ',
          // The tool name alone ("Allow Bash?") is not enough to decide on.
          body: [toolName, summariseToolInput(input)].filter(Boolean).join(': ').slice(0, 160),
          tag: `perm-${requestId}`,
        });
      run.emit('permission', {
        requestId,
        toolName,
        // A question is not a permission decision — allow/deny is the wrong
        // vocabulary for it, so the client renders the real options instead.
        kind: question ? 'question' : plan != null ? 'plan' : 'permission',
        question,
        questions,
        // The plan is the whole point of the prompt — a 300-character JSON
        // excerpt of it is not something anyone can approve.
        plan,
        input: question || plan != null ? null : summariseToolInput(input),
        expiresAt: Date.now() + PERMISSION_TIMEOUT_MS,
      });
    });
  }

  /**
   * Answer a pending prompt.
   *
   * `always` allows this tool for the rest of the chat. `answers` carries the
   * replies to an AskUserQuestion, keyed by question text. They go back as an
   * ALLOW with `updatedInput.answers`, so the model gets a real tool result
   * ("Your questions have been answered: …"), not a denial. Verified live
   * 2026-10-03 on SDK 0.3.258: two questions, one multi-select, no denials.
   *
   * The deny channel remains for two cases: "in my own words" (no answer, so
   * the model should ask in plain text) and an answer that can't be matched to
   * the questions, which still reaches the model as text.
   */
  decide(requestId, decision, answer = '', answers = null) {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (decision === 'always') this.alwaysAllow.add(entry.toolName);
    entry.run.emit('permission_decided', { requestId, decision, answer });

    if (decision === 'answer') {
      const matched = matchAnswers(entry, answers, answer);
      if (matched) {
        entry.resolve({ behavior: 'allow', updatedInput: { ...entry.input, answers: matched } });
        return true;
      }
      entry.resolve({
        behavior: 'deny',
        message: answer
          ? `The user answered: ${answer}`
          : 'The user would rather answer in their own words — ask in plain text.',
      });
      return true;
    }
    const allow = decision === 'allow' || decision === 'always';
    entry.resolve(allow
      ? { behavior: 'allow', updatedInput: entry.input }
      : { behavior: 'deny', message: denyMessage(entry, answer) });
    return true;
  }

  /** Deny everything still outstanding — the turn is over or the session died. */
  flushPending(reason) {
    for (const [requestId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.run.emit('permission_decided', { requestId, decision: 'cancelled' });
      entry.resolve({ behavior: 'deny', message: reason });
    }
    this.pending.clear();
  }

  /** Async iterable handed to the SDK; yields user messages as they arrive. */
  async *input() {
    while (!this.closed) {
      if (this.inbox.length) {
        yield this.inbox.shift();
        continue;
      }
      const next = await new Promise((resolve) => { this.waiter = resolve; });
      if (next === null) return;
    }
  }

  push(message) {
    this.inbox.push({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: message }] },
    });
    const w = this.waiter;
    this.waiter = null;
    if (w) w(true);
  }

  close() {
    this.closed = true;
    const w = this.waiter;
    this.waiter = null;
    if (w) w(null);
  }
}

const sessions = new Map();

export function getRun(id) {
  return runs.get(id) ?? null;
}

export function activeRuns() {
  return [...runs.values()].filter((r) => !r.done).map((r) => r.summary());
}

/** True when a turn is already in flight for this conversation. */
export function liveSession(sessionId) {
  const s = sessionId ? sessions.get(sessionId) : null;
  return s && !s.closed && s.currentRun && !s.currentRun.done ? s : null;
}

/**
 * Stop one live background task — an agent, or a command that outlived its
 * turn (a dev server, say). Only a task the session currently reports can be
 * stopped. The SDK then emits `background_tasks_changed`, which clears it on
 * every client.
 */
export async function stopBackgroundTask(sessionId, taskId) {
  const s = sessionId ? sessions.get(sessionId) : null;
  if (!s || s.closed || !s.handle || !s.bgTasks.has(taskId)) return false;
  await s.handle.stopTask(taskId);
  return true;
}

/**
 * Close conversations nobody is using.
 *
 * Each live conversation holds a `claude` child process with its own MCP
 * connections. Before this existed the app leaked one per conversation for the
 * lifetime of the server — seven were alive after a day of ordinary use.
 */
function reapSessions() {
  const now = Date.now();
  const idle = [...sessions.values()]
    .filter((s) => !s.closed && !s.busy)
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

  for (const s of idle) {
    if (now - s.lastUsedAt > SESSION_IDLE_MS) s.shutdown('Idle — conversation closed.');
  }

  // Even if none are stale, don't hold more than the ceiling.
  const live = [...sessions.values()].filter((s) => !s.closed);
  if (live.length <= MAX_LIVE_SESSIONS) return;
  const spare = live.filter((s) => !s.busy).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  for (const s of spare.slice(0, live.length - MAX_LIVE_SESSIONS)) {
    s.shutdown('Too many open conversations — oldest closed.');
  }
}

// Sweep often enough that the idle window means what it says, but never more
// than once a minute in production.
const reaper = setInterval(reapSessions, Math.max(5_000, Math.min(60_000, SESSION_IDLE_MS / 2)));
reaper.unref?.();


/*
 * Notify the phone, but only when nobody is watching.
 *
 * A live SSE subscriber means the app is open and streaming, so a notification
 * would duplicate what is already on screen. iOS forbids silent push — every
 * message must display something — so the filtering has to happen here, on the
 * server, rather than being suppressed in the service worker.
 *
 * When iOS backgrounds the PWA it tears down the EventSource, so `subscribers`
 * emptying is a good proxy for "the screen is not in front of them".
 */
/** The reply's opening line, for a notification body. */
function lastAssistantText(run) {
  for (let i = run.events.length - 1; i >= 0; i -= 1) {
    const ev = run.events[i];
    if (ev.type !== 'claude' || ev.data?.type !== 'result') continue;
    const text = String(ev.data.result ?? '').replace(/\s+/g, ' ').trim();
    return text.length > 150 ? `${text.slice(0, 147)}…` : text;
  }
  return '';
}

async function notifyIfUnwatched(run, payload) {
  if (!run || run.subscribers.size > 0) return;
  await pushFor(run, payload);
}

async function pushFor(run, payload) {
  try {
    /*
     * Lead with the chat's name. "Claude replied" tells you nothing when three
     * conversations are open; the name is the only part that says which one
     * needs you, and on a lock screen it is often all that is read.
     */
    const chat = run.sessionId ? await sessionTitle(run.sessionId) : null;
    const title = chat ? `${payload.prefix ?? ''}${chat}`.trim() : payload.title;
    await sendPush({
      ...payload,
      title: title || payload.title,
      url: run.sessionId ? `/?chat=${run.sessionId}` : '/',
    });
  } catch {
    // A failed notification must never disturb the run that triggered it.
  }
}

function pruneRuns() {
  if (runs.size <= MAX_RUNS) return;
  const finished = [...runs.values()]
    .filter((r) => r.done)
    .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  while (runs.size > MAX_RUNS && finished.length) {
    const victim = finished.shift();
    if (victim.cleanupTimer) clearTimeout(victim.cleanupTimer);
    runs.delete(victim.id);
  }
}

/**
 * Pull the real questions out of an AskUserQuestion call.
 *
 * Without this the card showed the tool's raw JSON payload next to Allow/Deny
 * buttons, which answers the wrong question entirely: the user was being asked
 * something, not asked to grant a permission.
 *
 * The tool asks one to four questions per call. Only the first used to be
 * parsed, so the rest were never shown and Claude picked its own defaults for
 * them (reported 2026-10-03: asked three, shown one).
 */
const MAX_QUESTIONS = 4;

function parseQuestions(toolName, input) {
  if (toolName !== 'AskUserQuestion') return null;
  const list = (Array.isArray(input?.questions) ? input.questions : [])
    .filter((q) => q && typeof q === 'object')
    .slice(0, MAX_QUESTIONS)
    .map((q) => ({
      header: typeof q.header === 'string' ? q.header : '',
      question: typeof q.question === 'string' ? q.question : '',
      multiSelect: Boolean(q.multiSelect),
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o) => o && typeof o.label === 'string')
        .map((o) => ({
          label: o.label,
          description: typeof o.description === 'string' ? o.description : '',
        }))
        .slice(0, 6),
    }));
  return list.length ? list : null;
}

/**
 * The answers map the SDK expects: every question asked, keyed by its exact
 * text. Returns null unless every question has an answer, so a partial reply
 * falls back to the text channel instead of leaving a question silently blank.
 *
 * A client from before structured answers sends only `answer`; with a single
 * question that label is still unambiguous, so it is accepted.
 */
function matchAnswers(entry, answers, answer) {
  if (entry.toolName !== 'AskUserQuestion') return null;
  const asked = (Array.isArray(entry.input?.questions) ? entry.input.questions : [])
    .map((q) => q?.question)
    .filter((q) => typeof q === 'string');
  if (!asked.length) return null;
  if (!answers && answer && asked.length === 1) return { [asked[0]]: answer };
  if (!answers) return null;
  const out = {};
  for (const q of asked) {
    if (typeof answers[q] !== 'string' || !answers[q].trim()) return null;
    out[q] = answers[q];
  }
  return out;
}

/**
 * What the model reads when a prompt is refused. A plan sent back with notes
 * carries them, so Claude revises against what was actually asked for instead
 * of opening another round of "what would you like changed?".
 */
function denyMessage(entry, feedback) {
  if (entry.plan == null) return 'Denied from the phone.';
  return feedback
    ? `The user did not approve this plan. Their feedback:\n\n${feedback}\n\nStay in plan mode, revise the plan to address it, and present it again with ExitPlanMode.`
    : 'The user did not approve this plan. Stay in plan mode and ask what they want changed.';
}

/** Plans run to 25k characters in practice; this only guards against a runaway. */
const MAX_PLAN_CHARS = 100_000;
const PLANS_DIR = path.join(os.homedir(), '.claude', 'plans');

/**
 * Pull the plan text out of an ExitPlanMode call.
 *
 * The tool carries the plan as markdown in `plan`, alongside `planFilePath`.
 * Returns null for any other tool, and '' when the call carried no plan at all,
 * so the card still renders as a plan review rather than a generic permission.
 * The file is read only as a fallback, and only from Claude's own plans
 * directory — the path comes from model output and must not become a way to
 * read arbitrary files onto the phone.
 */
function parsePlan(toolName, input) {
  if (toolName !== 'ExitPlanMode') return null;
  let text = typeof input?.plan === 'string' ? input.plan : '';
  const file = typeof input?.planFilePath === 'string' ? path.resolve(input.planFilePath) : '';
  if (!text.trim() && file.startsWith(PLANS_DIR + path.sep)) {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      // Missing or unreadable — the card says so instead of showing nothing.
    }
  }
  return text.length > MAX_PLAN_CHARS ? `${text.slice(0, MAX_PLAN_CHARS)}\n\n…(truncated)` : text;
}

/** First heading or line of a plan, for the notification body. */
function planTitle(plan) {
  const line = plan.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean);
  return (line || 'Claude has a plan for you to review.').slice(0, 160);
}

/*
 * Model names arrive as aliases ("sonnet") or full ids ("claude-sonnet-4-6"),
 * so a string comparison would miss a collision between the two spellings of
 * one model. Compare the family instead.
 *
 * An unset main model means "whatever the user's default resolves to", which
 * this module cannot know — treated as no collision, and the SDK still refuses
 * the pair if it turns out to be one. That is a startup error either way, but
 * it can only happen when someone sets FALLBACK_MODEL to their own default.
 */
const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'];

function modelFamily(name) {
  if (typeof name !== 'string' || !name) return null;
  const lower = name.toLowerCase();
  return MODEL_FAMILIES.find((f) => lower.includes(f)) ?? lower;
}

export function sameModelFamily(a, b) {
  const fa = modelFamily(a);
  const fb = modelFamily(b);
  return Boolean(fa && fb && fa === fb);
}

/** A short, safe label for a tool's arguments — file writes carry whole files. */
function summariseToolInput(input) {
  if (!input || typeof input !== 'object') return null;
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt']) {
    const v = input[key];
    if (typeof v === 'string' && v) return v.length > 300 ? `${v.slice(0, 297)}…` : v;
  }
  const json = JSON.stringify(input);
  return json.length > 300 ? `${json.slice(0, 297)}…` : json;
}

function buildOptions(session) {
  const options = {
    cwd: WORKSPACE_DIR,
    // The phone answers permission prompts. Without this the SDK has no prompt
    // surface, so anything the classifier won't auto-approve is denied outright.
    canUseTool: (toolName, input) => session.ask(toolName, input),
    // Reuse the CLI already installed and auto-updating on this box rather than
    // the copy the SDK bundles, so the app and the terminal never diverge.
    pathToClaudeCodeExecutable: CLAUDE_BIN,
    includePartialMessages: true,
    permissionMode: session.permissionMode,
    additionalDirectories: [...EXTRA_DIRS],
    // Pre-approved so they never reach the prompt. With PROMPT_FOR_MCP the
    // connectors are dropped from this list and get asked about individually.
    allowedTools: [
      ...(PROMPT_FOR_MCP ? [] : ALLOWED_MCP_SERVERS),
      ...ALLOWED_BUILTIN_TOOLS,
      'mcp__steps__*',   // v76: the shared Steps list; never worth a prompt
    ],
    // v76: Steps — the build runbook shared with the user (lib/steps-tools.js).
    // The server resolves which list at call time from the live session id.
    mcpServers: { steps: stepsServer(() => session.sessionId) },
    systemPrompt: { type: 'preset', preset: 'claude_code', append: STEPS_PROMPT },
  };
  if (session.model) options.model = session.model;
  if (session.effort && EFFORT_LEVELS.includes(session.effort)) options.effort = session.effort;
  if (session.sessionId) options.resume = session.sessionId;
  if (session.agent) options.agent = session.agent;
  // A phone is a bad place to discover a runaway spend, and an overloaded
  // primary model shouldn't end the turn.
  if (MAX_BUDGET_USD) options.maxBudgetUsd = MAX_BUDGET_USD;
  // The SDK refuses a fallback naming the same model as the main one, and the
  // failure is fatal at startup rather than a warning — so a user picking the
  // fallback's model could not start a conversation at all.
  if (FALLBACK_MODEL && !sameModelFamily(options.model, FALLBACK_MODEL)) {
    options.fallbackModel = FALLBACK_MODEL;
  }
  return options;
}

/**
 * Consume the SDK's message stream, routing each message to whichever run owns
 * the current turn. A `result` message ends that turn but leaves the session
 * open for the next one.
 */
async function consume(session) {
  try {
    for await (const msg of session.handle) {
      const bgChanged = trackBackground(session, msg);

      // A main-thread `init` after the current turn's `result` is the CLI
      // starting a new turn of its own — Claude following up on a finished
      // agent. End the old turn now, so the debounce below cannot swallow it.
      if (isMainThread(msg) && msg.type === 'system' && msg.subtype === 'init') {
        const fg = session.currentRun;
        if (fg && !fg.done && fg.pendingResult) finishTurn(session, fg);
      }

      const run = routeMessage(session, msg);
      if (!run) continue;

      // Learn the real session id as soon as Claude reports it, so a new
      // conversation becomes resumable and the client can label it.
      if (typeof msg.session_id === 'string' && msg.session_id !== session.sessionId) {
        session.sessionId = msg.session_id;
        sessions.set(msg.session_id, session);
        run.sessionId = msg.session_id;
        run.emit('session', { sessionId: msg.session_id });
        // Record the launch settings now the id exists, so the run bar reads
        // correctly on another device before this chat has any turns.
        persistSessionSettings(session);
      }

      // Signatures on thinking blocks are large base64 and useless to the UI.
      // Everything else passes through verbatim so the client decides rendering.
      if (msg.type === 'stream_event' && msg.event?.delta?.type === 'signature_delta') continue;

      run.emit('claude', msg);
      if (bgChanged) run.emit('background', { tasks: bgSnapshot(session) });

      // An interrupt ends the turn without a `result`; the CLI reports it as a
      // system status instead. Close the run so the queue can advance.
      if (msg.type === 'system' && msg.subtype === 'interrupted') {
        endTurn(session, run);
        continue;
      }

      // A turn ends on `result`. Subagents make several arrive per turn, so the
      // run closes on the last one — recognised by the input queue being empty
      // and no further message pending.
      if (msg.type === 'result' && run === session.currentRun) {
        run.pendingResult = true;
        queueMicrotask(() => {
          if (run.pendingResult && !run.done) endTurn(session, run);
        });
      }
    }
  } catch (err) {
    const run = session.currentRun;
    if (run && !run.done) {
      notifyIfUnwatched(run, {
        type: 'failure',
        title: 'Turn failed',
        prefix: 'Failed — ',
        body: String(err?.message ?? err).slice(0, 140),
        tag: `fail-${run.id}`,
      });
      run.emit('fatal', { message: err?.message ?? String(err) });
      run.finish({ exitCode: 1, error: err?.message });
    }
  } finally {
    // A pending prompt whose session has died would hang the SDK forever.
    session.flushPending('The conversation ended before you answered.');
    session.closed = true;
    if (session.sessionId) sessions.delete(session.sessionId);
    const run = session.currentRun;
    if (run && !run.done) run.finish({ exitCode: 0 });
    // The process is gone, and any agent with it.
    clearTimeout(session.bgGrace);
    session.bgTasks.clear();
    if (session.bgRun && !session.bgRun.done) session.bgRun.finish({ exitCode: 0 });
  }
}

/* ---------------- background agents ---------------- */

/** No `parent_tool_use_id`: the conversation itself, not a subagent. */
function isMainThread(msg) {
  return !msg.parent_tool_use_id;
}

/**
 * Keep the session's view of its background agents current. Returns true when
 * membership changed, so the change can be announced on the routed run.
 */
function trackBackground(session, msg) {
  if (msg.type !== 'system') return false;
  if (msg.subtype === 'task_started' && msg.task_id) {
    if (msg.tool_use_id) session.taskTools.set(msg.task_id, msg.tool_use_id);
    if (msg.is_backgrounded && msg.tool_use_id) session.bgToolUseIds.add(msg.tool_use_id);
    return false;
  }
  // A foreground agent moved to the background (Ctrl+B in the terminal).
  if (msg.subtype === 'task_updated' && msg.patch?.is_backgrounded && msg.task_id) {
    const id = session.taskTools.get(msg.task_id);
    if (id) session.bgToolUseIds.add(id);
    return false;
  }
  if (msg.subtype !== 'background_tasks_changed' || !Array.isArray(msg.tasks)) return false;
  // Ambient tasks are CLI housekeeping, excluded from activity per the SDK.
  session.bgTasks = new Map(msg.tasks
    .filter((t) => t && t.task_id && !t.ambient)
    .map((t) => [t.task_id, { description: t.description ?? '', type: t.task_type ?? '' }]));
  armBgGrace(session);
  return true;
}

/**
 * Close a background run that has no agents left, unless Claude follows up.
 * Normally Claude does within a moment (0.1s measured) and that promotes the
 * run; if it doesn't, "agent running" must not stay up forever.
 *
 * Armed from every place a background run can be left without tasks, not only
 * from `background_tasks_changed`. A background shell's terminal
 * `task_notification` arrives AFTER the empty `background_tasks_changed`, and
 * routing it used to open a fresh background run that nothing ever closed —
 * the chat showed an agent running until the server restarted (2026-10-01).
 */
function armBgGrace(session) {
  clearTimeout(session.bgGrace);
  const bg = session.bgRun;
  if (session.bgTasks.size || !bg || bg.done || bg.promoted) return;
  session.bgGrace = setTimeout(() => {
    if (bg.done || bg.promoted || session.bgTasks.size) return;
    if (session.bgRun === bg) session.bgRun = null;
    bg.finish({ exitCode: 0 });
  }, BG_GRACE_MS);
  session.bgGrace.unref?.();
}

const BG_GRACE_MS = 5000;

function bgSnapshot(session) {
  return [...session.bgTasks.entries()].map(([taskId, t]) => ({
    taskId,
    toolUseId: session.taskTools.get(taskId) ?? null,
    description: t.description,
    type: t.type,
  }));
}

function ensureBgRun(session) {
  if (session.bgRun && !session.bgRun.done) return session.bgRun;
  const run = new Run({
    sessionId: session.sessionId,
    model: session.model,
    permissionMode: session.permissionMode,
    effort: session.effort,
    background: true,
  });
  run.session = session;
  runs.set(run.id, run);
  pruneRuns();
  session.bgRun = run;
  // A client attaching mid-agent needs the current set, not just later changes.
  run.emit('background', { tasks: bgSnapshot(session) });
  return run;
}

/** Messages that open or continue a main-thread turn, as opposed to status noise. */
function opensTurn(msg) {
  if (msg.type === 'system') return msg.subtype === 'init';
  return msg.type === 'stream_event' || msg.type === 'assistant'
    || msg.type === 'user' || msg.type === 'result';
}

/**
 * Which run owns a message. Before background agents this was simply the
 * current turn, and anything arriving between turns was dropped — which lost
 * a background agent's whole run and Claude's follow-up to it.
 */
function routeMessage(session, msg) {
  const fg = session.currentRun && !session.currentRun.done ? session.currentRun : null;
  const isTask = msg.type === 'system' && typeof msg.subtype === 'string'
    && msg.subtype.startsWith('task_');
  const bgOwned = (msg.parent_tool_use_id && session.bgToolUseIds.has(msg.parent_tool_use_id))
    || (isTask && msg.tool_use_id && session.bgToolUseIds.has(msg.tool_use_id));

  // A background agent's traffic never lands in a foreground turn: the turn you
  // are having with Claude is not the agent's.
  if (bgOwned) {
    const run = ensureBgRun(session);
    // Late traffic from an agent that has already finished (a background
    // shell's failure notice, say) must not hold the run open.
    if (!session.bgTasks.size) armBgGrace(session);
    return run;
  }
  if (fg) return fg;

  // No turn open. Claude starting to speak on its own is a follow-up to an
  // agent: promote the background run into a real turn, so its result ends it
  // normally and a message sent meanwhile queues behind it.
  if (isMainThread(msg) && opensTurn(msg)) {
    const run = ensureBgRun(session);
    if (!run.promoted) {
      run.promoted = true;
      clearTimeout(session.bgGrace);
      session.bgRun = null;
      session.currentRun = run;
      run.emit('promoted', {});
    }
    return run;
  }
  // Status noise between turns goes to the background run if there is one.
  return session.bgRun && !session.bgRun.done ? session.bgRun : null;
}

/**
 * Close out the current turn and promote the next queued message, if any.
 *
 * Deferred briefly as a safety margin. The "several results per turn" this
 * once guarded against were background agents: measured 2026-09-27, a
 * foreground agent's turn emits exactly one `result`, and a background agent's
 * later follow-up now arrives on its own background run instead.
 */
function endTurn(session, run) {
  setTimeout(() => finishTurn(session, run), 250);
}

/**
 * "Claude replied" fires once the chat has come to rest, not on every turn.
 *
 * Background agents each wake Claude when they report back, and each wake is a
 * full turn — often one line ("F4 confirmed, 8 still running"). Pushing on
 * every turn end sent 18 notifications in 40 seconds for one chat that ran 9
 * verification agents (`71f61031`, 2026-10-02). So: no push while agents are
 * still running (their follow-up will end in a turn of its own), and a short
 * settle window that a following turn cancels. Background *commands* don't hold
 * it: a dev server never exits, and would silence the chat for good. The only reply pushed is the
 * last one. Whether the turn was watched is decided at its end, because by the
 * time the timer fires the finished run has no subscribers either way.
 */
const TURN_PUSH_SETTLE_MS = 8000;

function agentsRunning(session) {
  for (const t of session.bgTasks.values()) if (t.type !== 'local_bash') return true;
  return false;
}

/** `busy` minus background tasks, which `agentsRunning` judges separately. */
function turnOpen(session) {
  return Boolean((session.currentRun && !session.currentRun.done) || session.queue.length
    || session.pending.size || session.bgRun?.promoted);
}

function scheduleTurnPush(session, run, reply) {
  clearTimeout(session.turnPush);
  session.turnPush = null;
  if (run.subscribers.size > 0 || agentsRunning(session)) return;
  session.turnPush = setTimeout(() => {
    session.turnPush = null;
    // Another turn started or is queued, or an agent launched: that one reports.
    if (turnOpen(session) || agentsRunning(session)) return;
    pushFor(run, {
      type: 'turn',
      title: 'Claude replied',
      prefix: '',
      body: reply || 'Your turn finished.',
      tag: `turn-${run.sessionId ?? run.id}`,
    });
  }, TURN_PUSH_SETTLE_MS);
  session.turnPush.unref?.();
}

function finishTurn(session, run) {
  if (run.done) return;
  run.pendingResult = false;
  // Read the last assistant text so the notification says something useful
  // rather than just "done".
  const reply = lastAssistantText(run);
  scheduleTurnPush(session, run, reply);
  // An agent still running: hand the client the run that will carry it.
  const bg = session.bgTasks.size ? ensureBgRun(session) : null;
  run.finish({ exitCode: 0, backgroundRunId: bg?.id ?? null });
  session.lastUsedAt = Date.now();   // idle clock starts when the turn ends
  // Housekeeping off the turn's critical path: name the chat if it is due, and
  // mirror Claude's own task list into the chat's task file.
  if (session.sessionId) {
    maybeAutoTitle(session.sessionId);
    refreshClaudePlan(session.sessionId).catch((err) => console.warn(`[todos] ${err?.message ?? err}`));
  }
  // Only the current turn advances the queue.
  if (session.currentRun !== run) return;
  const next = session.queue.shift();
  if (next) {
    session.currentRun = next.run;
    session.push(next.message);
  } else {
    session.currentRun = null;
  }
}

export function startRun({
  message, sessionId = null, model = null, permissionMode, effort = null, agent = null,
}) {
  const mode = PERMISSION_MODES.includes(permissionMode) ? permissionMode : DEFAULT_PERMISSION_MODE;
  const run = new Run({ sessionId, model, permissionMode: mode, effort });

  let session = sessionId ? sessions.get(sessionId) : null;
  if (session && session.closed) session = null;

  if (!session) {
    // Restore settings kept across an effort restart, so the rebuilt session
    // does not quietly revert to what the request happened to carry.
    const kept = sessionId ? pendingSettings.get(sessionId) : null;
    if (kept) pendingSettings.delete(sessionId);
    session = new Session({
      sessionId,
      model: kept?.model ?? model,
      permissionMode: kept?.permissionMode ?? mode,
      effort: kept?.effort ?? effort,
      agent,
    });
    if (sessionId) sessions.set(sessionId, session);
    try {
      session.handle = query({ prompt: session.input(), options: buildOptions(session) });
    } catch (err) {
      run.emit('fatal', { message: `Failed to start Claude: ${err.message}` });
      runs.set(run.id, run);
      // finish() rather than setting `done` by hand: the client clears its
      // streaming state on the `done` event, and skipping it left the thinking
      // indicator spinning under the error banner forever.
      run.finish({ exitCode: 1, error: err.message });
      return run;
    }
    session.pump = consume(session);
  }

  run.session = session;
  session.lastUsedAt = Date.now();
  if (session.sessionId) persistSessionSettings(session);
  runs.set(run.id, run);
  pruneRuns();
  // Opening a conversation is the natural moment to release stale ones.
  reapSessions();

  if (session.currentRun && !session.currentRun.done) {
    // A turn is already in flight. Queue behind it rather than starting a
    // second process against the same transcript.
    session.queue.push({ run, message });
  } else {
    session.currentRun = run;
    session.push(message);
  }
  return run;
}

/**
 * Redirect a turn that is already running — the "btw" case.
 *
 * A queued message does not interrupt generation: the model finishes its
 * current answer and only then reads the next input, so plain queueing is
 * type-ahead, not redirection. `interrupt` is what actually stops the turn.
 * Either way the message gets its **own** Run, because output with no run to
 * own it is dropped by the consumer.
 */
export async function steerRun({ sessionId, message, interrupt = true }) {
  const session = liveSession(sessionId);
  if (!session) return null;
  const current = session.currentRun;
  current.emit('steer', { message, interrupt });

  const run = new Run({
    sessionId: session.sessionId,
    model: session.model,
    permissionMode: session.permissionMode,
    effort: session.effort,
  });
  run.session = session;
  runs.set(run.id, run);
  pruneRuns();
  session.queue.push({ run, message });

  if (interrupt) {
    try {
      await session.handle.interrupt();
    } catch {
      // An interrupt that arrives after the turn already ended is not an error;
      // the queued run is promoted by endTurn either way.
    }
  }
  return run;
}

/**
 * Answer a permission prompt. `decision` is 'allow', 'deny', or 'always'
 * (allow this tool for the rest of the conversation).
 */
export function decidePermission({ sessionId, requestId, decision, answer, answers = null }) {
  const session = sessionId ? sessions.get(sessionId) : null;
  if (!session || session.closed) return false;
  return session.decide(requestId, decision, answer, answers);
}

/** Prompts still waiting on an answer, so a reopened app can show them. */
export function pendingPermissions(sessionId) {
  const session = sessionId ? sessions.get(sessionId) : null;
  if (!session) return [];
  return [...session.pending.entries()].map(([requestId, e]) => ({
    requestId,
    toolName: e.toolName,
    input: summariseToolInput(e.input),
  }));
}

/**
 * v74: every prompt waiting on an answer, across all live chats, for the
 * Inbox. Same fields the `permission` SSE event carries, so the client renders
 * them with the same card. In memory only: a restart ends the SDK sessions
 * these belong to, so nothing listed here could outlive one anyway.
 */
export function pendingInbox() {
  const out = [];
  for (const [sessionId, session] of sessions) {
    if (session.closed) continue;
    for (const [requestId, e] of session.pending) {
      out.push({
        sessionId: session.sessionId ?? sessionId,
        requestId,
        toolName: e.toolName,
        kind: e.question ? 'question' : e.plan != null ? 'plan' : 'permission',
        question: e.question,
        questions: e.questions,
        plan: e.plan,
        input: e.question || e.plan != null ? null : summariseToolInput(e.input),
        createdAt: e.createdAt,
        expiresAt: e.expiresAt,
      });
    }
  }
  // Deduplicate: a session can sit under its id twice briefly while rekeying.
  const seen = new Set();
  return out.filter((x) => (seen.has(x.requestId) ? false : seen.add(x.requestId)))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Attach an SSE response to a run, first replaying anything it missed. */
export function subscribe(run, res, sinceSeq = 0) {
  for (const ev of run.events) {
    if (ev.seq > sinceSeq) writeSseEvent(res, ev);
  }
  if (run.done) {
    res.end();
    return;
  }
  run.subscribers.add(res);
  res.on('close', () => run.subscribers.delete(res));
}

export function stopRun(run) {
  if (run.done) return false;
  run.emit('stopping', {});
  const session = run.session;
  // Stopping while a prompt is open must not leave the SDK waiting on it.
  session?.flushPending('Stopped before you answered.');
  if (session?.handle?.interrupt) {
    session.handle.interrupt().catch(() => {});
  }
  // The SDK acknowledges an interrupt asynchronously; don't let a wedged turn
  // hold the UI in its streaming state forever.
  const t = setTimeout(() => {
    if (!run.done) {
      session?.close();
      run.finish({ exitCode: 130 });
    }
  }, 6000);
  t.unref?.();
  return true;
}

/** Mirror a conversation's settings into the app's sidecar, best effort. */
function persistSessionSettings(session) {
  if (!session.sessionId) return;
  setSessionMeta(session.sessionId, {
    model: session.model ?? '',
    effort: session.effort ?? '',
    permissionMode: session.permissionMode ?? '',
  }).catch(() => {
    // Losing the sidecar only costs accuracy before the first turn; the
    // transcript takes over after that.
  });
}

/**
 * Change a live conversation's settings.
 *
 * Model and permission mode apply in place. **Effort cannot**: the SDK exposes
 * `setModel` and `setPermissionMode` but nothing for effort, which is fixed at
 * construction. Since a conversation now holds one long-lived process, changing
 * effort has to end that process so the next message starts with the new value
 * — otherwise the chip would claim a level the conversation isn't using.
 */
export async function updateSession(sessionId, { model, permissionMode, effort }) {
  const session = sessions.get(sessionId);
  if (!session || session.closed) return { applied: false };

  const effortChanged = effort !== undefined && (effort || null) !== (session.effort || null);
  if (effortChanged) {
    session.effort = effort || null;
    if (model !== undefined) session.model = model || null;
    if (permissionMode && PERMISSION_MODES.includes(permissionMode)) {
      session.permissionMode = permissionMode;
    }
    persistSessionSettings(session);
    // Keep the settings, drop the process. The transcript is on disk, so the
    // next message resumes with the new effort and loses nothing but warmth.
    const { sessionId: id, model: m, permissionMode: pm, effort: ef } = session;
    await session.shutdown('Effort changed — conversation restarted.');
    pendingSettings.set(id, { model: m, permissionMode: pm, effort: ef });
    return { applied: true, restarted: true };
  }

  if (!session.handle) return { applied: false };

  /*
   * Each setting is applied independently.
   *
   * A live change can be legitimately refused — `setPermissionMode('auto')`
   * throws on Haiku, since auto mode needs a model that can run the classifier.
   * Letting that reject the whole request meant a model change was lost because
   * an unrelated permission change failed.
   */
  const failed = [];
  if (model !== undefined && (model || null) !== (session.model || null)) {
    try {
      await session.handle.setModel(model || undefined);
      session.model = model || null;
    } catch (err) {
      failed.push({ setting: 'model', message: err.message });
    }
  }
  if (permissionMode && permissionMode !== session.permissionMode
      && PERMISSION_MODES.includes(permissionMode)) {
    try {
      await session.handle.setPermissionMode(permissionMode);
      session.permissionMode = permissionMode;
    } catch (err) {
      failed.push({ setting: 'permissionMode', message: err.message });
    }
  }
  persistSessionSettings(session);
  return { applied: true, restarted: false, failed };
}

/*
 * Settings for a conversation whose process was torn down for an effort change.
 * Without this the next message would rebuild the session from the request
 * alone and silently revert to the old effort.
 */
const pendingSettings = new Map();

export function stopAll() {
  for (const session of sessions.values()) {
    if (!session.closed) {
      session.handle?.interrupt?.().catch(() => {});
      session.close();
    }
  }
}
