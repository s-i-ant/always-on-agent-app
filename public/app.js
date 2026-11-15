import { renderMarkdown, escapeHtml } from './md.js';
import { initAutocomplete, ICONS } from './complete.js';
import { friendlySchedule } from './schedule.js';
import { todoAttachBlock, planProgress, moveItem, remapKeys } from './todos.js';
import { folderMatchers, inferFolder } from './folder.js';
import * as store from './store.js';
import { applyOrder } from './order.js';
import './diagram.js';   // v89: draws ```mermaid blocks wherever markdown is rendered

const $ = (id) => document.getElementById(id);

/*
 * Access provider state from /api/auth/state, set before boot. Declared here,
 * not beside the sign-in code, because api() reads it and a `let` further down
 * would be in its temporal dead zone for any earlier call.
 */
let authState = null;

/*
 * Projects setting (Settings → Projects; lib/settings.js). Off by default. The
 * last known value is kept on the device so the first paint, before the server
 * answers, already shows the right views. Declared up here because `state`
 * reads it while initialising.
 */
let projectsCfg = null;
try { projectsCfg = JSON.parse(localStorage.getItem('aaa.projects') || 'null'); } catch { /* private mode */ }
/*
 * v99: listening for "new build" before anything else. The worker can say so
 * while this module is still waiting on the editor import below, and a
 * message with no listener yet is lost (the page never reloaded into the
 * build it had just downloaded). Acted on once the app is up.
 */
let shellUpdateSeen = false;
let shellUpdateHandler = null;
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type !== 'shell-updated') return;
  shellUpdateSeen = true;
  shellUpdateHandler?.();
});
navigator.serviceWorker?.startMessages?.();

// v78: the live-preview composer (editor.js, CodeMirror 6). If its bundle
// can't load, the plain textarea stays and everything else works as before.
// v82: one retry, and the outcome shows in Settings → Developer. A load during
// a service restart once left the plain box in place for a whole session (no
// heading styling) with nothing to show why. The retry uses a fresh URL
// because some engines cache a failed module import; a failed dependency
// (vendor/cm6.js) keeps its URL, so the service worker's cache fallback on a
// 5xx (sw.js, v82) is the main defence.
let editorError = null;
const editorMod = await import('./editor.js')
  .catch(() => new Promise((r) => setTimeout(r, 1500)).then(() => import('./editor.js?retry=1')))
  .catch((err) => { editorError = err; console.error('Composer editor failed to load:', err); return null; });

const el = {
  app: $('app'),
  transcript: $('transcript'),
  input: editorMod ? editorMod.createComposer($('input'), { onEnter: (shift, mod) => composerEnter(shift, mod) }) : $('input'),
  composer: $('composer'),
  sendBtn: $('sendBtn'),
  sendIcon: $('sendIcon'),
  title: $('title'),
  headerMeta: $('headerMeta'),
  chatSearch: $('chatSearch'),
  archToggle: $('archToggle'),
  viewSeg: $('viewSeg'),
  drawer: $('drawer'),
  scrim: $('scrim'),
  sheet: $('sheet'),
  sessionList: $('sessionList'),
  errBanner: $('errBanner'),
  jumpBtn: $('jumpBtn'),
  runbar: $('runbar'),
  modelChip: $('modelChip'),
  effortChip: $('effortChip'),
  permChip: $('permChip'),
  pickSheet: $('pickSheet'),
  pickTitle: $('pickTitle'),
  pickList: $('pickList'),
  info: $('info'),
  usage: $('usage'),
  sessionIdText: $('sessionIdText'),
  copyResume: $('copyResume'),
  copyId: $('copyId'),
  installHint: $('installHint'),
  attachments: $('attachments'),
  fileInput: $('fileInput'),
  filesSheet: $('filesSheet'),
  fileList: $('fileList'),
  filesPath: $('filesPath'),
  filesZip: $('filesZip'),
  filesUp: $('filesUp'),
  menuBtn: $('menuBtn'),
  turnUp: $('turnUp'),
  turnDown: $('turnDown'),
  tabStrip: $('tabStrip'),
  chatFolder: $('chatFolder'),
  blurCard: $('blurCard'),
  todoBtn: $('todoBtn'),
  todoBadge: $('todoBadge'),
  todoSheet: $('todoSheet'),
  todoList: $('todoList'),
  todoFilter: $('todoFilter'),
  moreBtn: $('moreBtn'),
  moreMenu: $('moreMenu'),
  statusStrip: $('statusStrip'),
  statusText: $('statusText'),
  transcriptWrap: document.querySelector('.transcript-wrap'),
  planStrip: $('planStrip'),
  chatGrid: $('chatGrid'),
  projPage: $('projPage'),
  ppBody: $('ppBody'),
  contSheet: $('contSheet'),
  cgCards: $('cgCards'),
  chatsCount: $('chatsCount'),
  hub: $('hub'),
  hubBody: $('hubBody'),
  openSwitch: $('openSwitch'),
};

/*
 * v69: at 1024px and wider the chat list and the inspector are docked as
 * columns either side of the chat, instead of sliding over it. Same elements,
 * same code paths; only whether they cover the chat changes.
 */
const DESKTOP_MQ = window.matchMedia('(min-width: 1024px)');
function isDesktop() { return DESKTOP_MQ.matches; }

/*
 * Build stamp, surfaced in Settings alongside the server's newest asset time.
 * Bump alongside CACHE in sw.js. It is the only way to tell from the device
 * whether a reload actually took — a stale client has been mistaken for a
 * broken feature more than once.
 */
const BUILD = 'v10';

// Before anything renders, so the transcript never repaints in another face.
// v65 renamed the key: the old one synced 'atkinson' to every device as a
// default, not a choice, and would have pinned everyone to it over Literata.
try {
  document.documentElement.dataset.font = localStorage.getItem('aaa.readingFont') || 'literata';
} catch { document.documentElement.dataset.font = 'literata'; }

const PREFS_KEY = 'aaa.prefs';
const DRAFTS_KEY = 'aaa.drafts';
const TABS_KEY = 'aaa.tabs';
const COMMANDS_KEY = 'aaa.commands';

/*
 * Cross-device sync state — see "cross-device sync" below. Declared up here
 * because savePrefs() reaches it and can run before that section evaluates.
 */
const SYNC_POLL_MS = 30_000;
const sync = {
  ready: false,       // first pull done; nothing is pushed before it, or a stale
                      // device would overwrite the shared copy on launch
  rev: null,          // server change counter last seen
  metaRev: null,      // chat-list change counter (rename/pin/group/archive)
  base: [],           // tab ids as the server last reported them
  titles: new Map(),  // tab titles as the server last reported them
  prefs: {},          // shared prefs as the server last reported them
  tabTimer: null,     // debounced tab push
  epoch: 0,           // bumped per push; a pull begun before one is stale
  seeded: false,      // prefs seeded once per launch; never loop if the server drops one
  seen: null,         // v74: { floor, at: { id: iso } } — when each chat was last on screen, any device
  ordersSeeded: false, // v95: this device's orders donated once to a server that has none
  heldTabs: null,     // v99: the server's tabs, received while a push was queued
  tabsKnown: false,   // v99: the open set has been heard from the server (or we gave up waiting)
};

/*
 * v99: how long launch waits for the shared open set before drawing this
 * device's own copy. That copy can be hours old on a device you haven't used,
 * and drawing it first is what made closed chats flash back on a refresh or a
 * switch between devices. On the tailnet the answer takes one round trip;
 * the wait only runs out when the server can't be reached.
 */
const TABS_WAIT_MS = 1500;
// A copy this recent is trusted at once (a refresh, a quick relaunch): only a
// device that has been away waits for the server.
const TABS_FRESH_MS = 2 * 60_000;
const TABS_SYNCED_KEY = 'aaa.tabsSyncedAt';

function localTabsFresh() {
  try { return Date.now() - Number(localStorage.getItem(TABS_SYNCED_KEY) || 0) < TABS_FRESH_MS; } catch { return false; }
}

// v74 Inbox (see "Inbox" below) and v73 list dragging. Up here so nothing can
// reach them before they are initialised during boot.
const inbox = { items: [], msgs: new Map(), decisions: [], timer: null, inflight: null };   // v98: decisions
const SEEN_SLACK_MS = 5000;   // a transcript's last write can land just after the "done" that marked it seen
let seenQueue = new Set();
let seenTimer = null;
const DRAG_HOLD_MS = 350;
const DRAG_SLOP_PX = 8;
let listDrag = null;
let dragJustEnded = false;

/*
 * v95: the order you dragged Pinned, Projects, the Inbox sections and each
 * project's one-offs into (see public/order.js). Shared through ui-state; also
 * kept on this device, so a drag survives a reload before the server knows it.
 */
const ORDERS_KEY = 'aaa.orders';
let uiOrders = (() => {
  try { return JSON.parse(localStorage.getItem(ORDERS_KEY) || '{}') ?? {}; } catch { return {}; }
})();

/*
 * Chat task lists — see that section below. Declared up here because
 * renderTabs() reads the counts and can run before that section evaluates.
 */
const TODO_TOOLS = new Set(['TaskCreate', 'TaskUpdate']);
const todoCounts = new Map();   // sessionId -> open human tasks, from /api/sessions
let sessionCache = [];          // last chat list, for the copy/move picker
// Projects (v70): the last /api/projects answer, the page on screen, and each
// project's open tasks as last fetched (see "projects" below).
// v100: `hosts` — each project's Steps list as a chat-shaped object (projectHost).
const proj = { data: null, inflight: null, open: null, hosts: new Map(), assigning: null, cont: null };
const todoUi = { selecting: false, selected: new Set(), editing: null, drag: null, folder: '', open: new Set(), showDone: false,
  // v98: decisions answered in own words (id → draft), folds, heads-up details shown
  decOwn: new Map(), showDecided: false, showSeen: false, noteOpen: new Set() };
// v100: the Steps pane's type filter and folded sections (see paintStepsFilter).
const STEPS_VIEW_KEY = 'aaa.stepsView';
const STEP_SECTIONS = ['decisions', 'notes', 'steps'];
const stepsView = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(STEPS_VIEW_KEY) || '{}');
    return { filter: STEP_SECTIONS.includes(v.filter) ? v.filter : 'all',
      collapsed: new Set((v.collapsed ?? []).filter((k) => STEP_SECTIONS.includes(k))) };
  } catch { return { filter: 'all', collapsed: new Set() }; }
})();

function saveStepsView() {
  try {
    localStorage.setItem(STEPS_VIEW_KEY, JSON.stringify({ filter: stepsView.filter, collapsed: [...stepsView.collapsed] }));
  } catch { /* private mode: this session only */ }
}

const SEND_PATH = 'M12 19V5M5 12l7-7 7 7';
const COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

/*
 * Conversation-scoped state.
 *
 * Everything that belongs to one chat — its messages, its draft, its run, its
 * event stream, its attachments — lives on that chat's object. The view simply
 * renders whichever one is active.
 *
 * This replaced a single global conversation, which caused two bugs that looked
 * unrelated but were the same defect: a background run appended its assistant
 * messages into whatever transcript was on screen, and its completion event
 * overwrote the global session id, silently misrouting the *next* message.
 * Nothing may be hoisted back into module scope.
 */
const convs = new Map();
let activeKey = null;
let newCounter = 0;
let nodes = [];   // DOM nodes for the active conversation only, parallel to its messages

const state = {
  model: '',
  effort: '',
  permissionMode: 'auto',
  chatQuery: '',
  showArchived: false,
  onlyTodos: false,    // drawer filter: chats with open tasks only
  view: projectsOn() ? 'projects' : 'chats',   // 'inbox' | 'projects' | 'chats' | 'agents' (projects is the top level when on)
  agents: null,
  lastUsage: null,
  browseDir: '',
  atBottom: true,
  status: null,
  initInfo: null,
  rateLimit: null,
  viewport: null,
};

function makeConv({ key, sessionId = null, title = 'New chat' }) {
  return {
    key,
    sessionId,
    title,
    messages: [],
    draft: '',
    attachments: [],
    runId: null,
    lastSeq: 0,
    streaming: false,
    current: null,
    currentIndex: -1,
    es: null,
    unread: false,
    reconnecting: false,
    bg: null,        // background-run stream slot; see attachBg
    bgTasks: [],     // live background agents, from `background` events
    // toolUseId -> { msgIndex, card }. Subagent records arrive tagged with the
    // parent_tool_use_id of the Agent call that spawned them, which is often
    // several bubbles back by the time they land, so the owning message has to
    // be looked up rather than assumed to be the current one.
    agentIdx: new Map(),
    runDenials: [],
    runDurationMs: 0,
    /*
     * Settings belong to the conversation, not the device.
     *
     * These used to live only in `state` (backed by localStorage), so opening a
     * chat on a second device showed that device's last choices rather than the
     * chat's. `null` means "inherit the default".
     */
    model: null,
    effort: null,
    permissionMode: null,
    /*
     * The human's task list for this chat (see "chat task lists"). `todos` is
     * the server's copy once loaded. Before the chat has a session id there is
     * no file to write, so tasks are held in `pendingTodos` and flushed on
     * rekey(); `todoSource` marks them as moved from another chat, which loses
     * them only once this one exists.
     */
    todos: null,
    pendingTodos: null,
    todoSource: null,
    attachTodos: false,
    todoChain: null,
    /*
     * Projects (v70). `projectId` / `part` / `side` mirror the sidecar.
     * `joinProject` is held on a chat that has no id yet and recorded in
     * rekey(); `projectHeader` is the brief line its first message carries.
     */
    projectId: null,
    part: null,
    side: false,
    joinProject: null,
    projectHeader: null,
  };
}

/** A conversation's setting, falling back to what a new chat would use. */
/** Copy server-derived settings onto a conversation. */
function applySessionSettings(c, settings) {
  if (!settings) return;
  c.model = settings.model?.value ?? null;
  c.effort = settings.effort?.value ?? null;
  c.permissionMode = settings.permissionMode?.value ?? null;
}

function convSetting(kind) {
  const c = active();
  const own = c?.[kind] ?? null;
  if (own) return own;
  // A started conversation with nothing recorded is genuinely on the default;
  // an unstarted one inherits whatever the composer is currently set to.
  return c?.sessionId ? null : (state[kind] || null);
}

function active() {
  return convs.get(activeKey) ?? null;
}

/** Give a freshly-started chat its real session id without losing its state. */
function rekey(c, sessionId) {
  if (c.sessionId === sessionId) return;
  c.sessionId = sessionId;
  if (c.key === sessionId) return;
  convs.delete(c.key);
  const wasActive = activeKey === c.key;
  retargetTab(c.key, sessionId);
  c.key = sessionId;
  convs.set(sessionId, c);
  if (wasActive) activeKey = sessionId;
  saveDrafts();
  // v76: join the project / inherit a steps list FIRST, so steps typed before
  // the first message land in the list this chat will use.
  (async () => {
    if (c.inheritSteps) {
      const steps = c.inheritSteps;
      c.inheritSteps = null;
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/meta`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ steps }),
      }).catch(() => {});
    }
    if (c.joinProject) await joinProject(c);
    await flushPendingTodos(c);
  })();
}

/* ---------------- preferences & drafts ---------------- */

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    state.model = p.model ?? '';
    state.effort = p.effort ?? '';
    state.permissionMode = p.permissionMode ?? 'auto';
    state.runAgent = p.runAgent ?? null;
    return p.lastSessionId ?? null;
  } catch {
    return null;
  }
}

function savePrefs() {
  writeLocalPrefs();
  // Which chat is on screen stays per device; the defaults are shared.
  pushPrefs({
    model: state.model || '',
    effort: state.effort || '',
    permissionMode: state.permissionMode || '',
    runAgent: state.runAgent ?? '',
  });
}

function writeLocalPrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      model: state.model,
      effort: state.effort,
      permissionMode: state.permissionMode,
      runAgent: state.runAgent ?? null,
      lastSessionId: active()?.sessionId ?? null,
    }));
  } catch { /* private mode */ }
}

function saveDrafts() {
  try {
    const out = {};
    for (const c of convs.values()) {
      if (c.sessionId && c.draft.trim()) out[c.sessionId] = c.draft;
    }
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(out));
  } catch { /* ignore */ }
}

function loadDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return {};
  }
}

/* ---------------- api ---------------- */

async function api(path, options) {
  const res = await fetch(path, options);
  // A lapsed password session: offer sign-in rather than a wall of errors.
  if (res.status === 401 && authState?.canSignIn) showSignIn();
  if (!res.ok) {
    let detail = `${res.status}`;
    try { detail = (await res.json()).error ?? detail; } catch { /* non-json */ }
    const err = new Error(detail);
    err.status = res.status;   // 409 from the task list means "changed elsewhere"
    throw err;
  }
  return res.json();
}

/** The banner is for blockers only — connection loss, crashes, hard limits. */
/*
 * The one banner, at three severities. Everything used to render as an error,
 * so "Reconnecting…" and "Exported to …" arrived in the same alarming red as a
 * crash — which trains you to ignore the banner entirely.
 */
function showError(message, level = 'err') {
  el.errBanner.textContent = message;
  el.errBanner.hidden = !message;
  el.errBanner.classList.toggle('err', level === 'err');
  el.errBanner.classList.toggle('warn', level === 'warn');
  el.errBanner.classList.toggle('ok', level === 'ok');
}

/* ---------------- rendering ---------------- */

function summariseInput(input) {
  if (!input || typeof input !== 'object') return null;
  for (const key of ['file_path', 'path', 'pattern', 'command', 'url', 'query', 'prompt', 'description', 'skill']) {
    const v = input[key];
    if (typeof v === 'string' && v) return v.length > 90 ? `${v.slice(0, 87)}…` : v;
  }
  return null;
}

/** The whole argument, for the expanded tool view. */
function fullInput(input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.command === 'string') return input.command;
  const parts = [];
  for (const [k, v] of Object.entries(input)) {
    const str = typeof v === 'string' ? v : JSON.stringify(v);
    if (str) parts.push(`${k}: ${str}`);
  }
  return parts.join('\n').slice(0, 4000);
}

/* ---------------- subagents ---------------- */

/*
 * Claude Code spawns subagents through a tool call; the CLI has named it both
 * `Task` and `Agent` across versions, so match either.
 */
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const isAgentTool = (name) => AGENT_TOOLS.has(name);

/**
 * Bind a subagent card to the message that spawned it.
 *
 * Keyed by the Agent call's tool_use id because that is the only identifier
 * shared by all three sources that describe one subagent: the `assistant`
 * records it emits (`parent_tool_use_id`), the `system` task events
 * (`tool_use_id`), and the tool call itself.
 */
function openAgentCard(c, toolUseId, msg, msgIndex, input) {
  if (!toolUseId || c.agentIdx.has(toolUseId)) return;
  const card = {
    id: toolUseId,
    type: input?.subagent_type ?? 'subagent',
    description: input?.description ?? '',
    prompt: input?.prompt ?? '',
    status: 'running',
    lastTool: '',
    tools: [],
    text: '',
    tokens: 0,
    toolUses: 0,
    durationMs: 0,
  };
  msg.agents = msg.agents ?? [];
  msg.agents.push(card);
  c.agentIdx.set(toolUseId, { msgIndex, card });
}

/** Apply an update to a card and repaint the message that owns it. */
function touchAgent(c, toolUseId, apply) {
  const hit = c.agentIdx.get(toolUseId);
  if (!hit) return false;
  apply(hit.card);
  paintAt(c, hit.msgIndex);
  return true;
}

/**
 * Subagent traffic — `assistant` and `user` records carrying a
 * `parent_tool_use_id`. Routed into the card instead of the parent's current
 * bubble, which previously had its tool list overwritten by whatever the
 * subagent happened to be running.
 */
function handleSubagent(c, o) {
  const content = o.message?.content;
  if (!Array.isArray(content)) return;
  touchAgent(c, o.parent_tool_use_id, (card) => {
    for (const b of content) {
      if (b?.type === 'tool_use') {
        card.tools.push({ name: b.name, input: summariseInput(b.input) });
        card.lastTool = b.name;
      } else if (b?.type === 'text' && typeof b.text === 'string') {
        card.text = b.text;
      }
    }
  });
}

/** The `system` task lifecycle events, which carry the richest progress data. */
function handleTaskEvent(c, o) {
  const id = o.tool_use_id;
  if (!id) return;
  if (o.subtype === 'task_started') {
    touchAgent(c, id, (card) => {
      card.type = o.subagent_type ?? card.type;
      card.description = o.description ?? card.description;
      card.prompt = o.prompt ?? card.prompt;
    });
  } else if (o.subtype === 'task_progress') {
    touchAgent(c, id, (card) => {
      card.lastTool = o.last_tool_name ?? card.lastTool;
      card.activity = o.description ?? '';
      card.tokens = o.usage?.total_tokens ?? card.tokens;
      card.toolUses = o.usage?.tool_uses ?? card.toolUses;
      card.durationMs = o.usage?.duration_ms ?? card.durationMs;
    });
  } else if (o.subtype === 'task_notification') {
    touchAgent(c, id, (card) => {
      card.status = o.status ?? 'completed';
      card.activity = '';
      if (o.summary) card.text = o.summary;
      card.tokens = o.usage?.total_tokens ?? card.tokens;
      card.toolUses = o.usage?.tool_uses ?? card.toolUses;
      card.durationMs = o.usage?.duration_ms ?? card.durationMs;
    });
  }
}

function agentCardHtml(card) {
  const running = card.status === 'running';
  const head = [
    escapeHtml(card.type),
    running ? (card.activity ? escapeHtml(card.activity) : 'working…') : escapeHtml(card.status),
  ].join(' · ');
  const facts = [];
  if (card.toolUses) facts.push(`${card.toolUses} tool call${card.toolUses === 1 ? '' : 's'}`);
  if (card.tokens) facts.push(`${tokens(card.tokens)} tokens`);
  if (card.durationMs) facts.push(`${(card.durationMs / 1000).toFixed(1)}s`);
  const body = [
    card.description ? `<div class="agent-desc">${escapeHtml(card.description)}</div>` : '',
    card.prompt ? `<pre class="agent-prompt">${escapeHtml(card.prompt)}</pre>` : '',
    card.tools.length
      ? `<div class="agent-tools">${card.tools
        .map((t) => `<div class="tool-detail"><b>${escapeHtml(t.name)}</b>${
          t.input ? `<pre>${escapeHtml(t.input)}</pre>` : ''
        }</div>`).join('')}</div>`
      : '',
    card.text ? `<div class="agent-result">${renderMarkdown(card.text)}</div>` : '',
  ].join('');
  return `<div class="agent-card${running ? ' running' : ''}">
      <button class="disclosure agent-toggle" type="button" aria-expanded="false">
        <span class="caret">&#9654;</span>
        ${running ? '<i class="dot"></i>' : ''}
        <b>${head}</b>
        <span class="disclosure-latest">${facts.join(' · ')}</span>
      </button><div class="disclosure-body" hidden>${body}</div>
    </div>`;
}

/** First meaningful line of reasoning, for the collapsed summary. */
function oneLine(text) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > 90 ? `${t.slice(0, 87)}…` : t;
}

const DECISION_LABEL = {
  allow: 'Allowed once',
  always: 'Allowed for this chat',
  deny: 'Denied',
  timeout: 'Expired — denied',
  cancelled: 'Cancelled — denied',
};

/**
 * Claude asking a question, with its real options as buttons.
 *
 * Distinct from a permission card because allow/deny answers the wrong
 * question: the user is being consulted, not asked to grant access.
 *
 * One AskUserQuestion call carries up to four questions. A single
 * single-choice question keeps the one-tap answer. Anything else (several
 * questions, or a multi-select) needs a pick per question, so the options
 * become toggles and one "Send answers" button sends them together. Only the
 * first question used to be shown; Claude chose for the rest.
 */
function questionList(msg) {
  return Array.isArray(msg.questions) && msg.questions.length ? msg.questions : [msg.question];
}

/** One tap answers it: a lone single-choice question. */
function isQuickQuestion(msg) {
  const qs = questionList(msg);
  return qs.length === 1 && !qs[0].multiSelect;
}

function questionHead(q) {
  return `${q.header ? `<div class="perm-kicker">${escapeHtml(q.header)}</div>` : ''}
    <div class="perm-head">${escapeHtml(q.question)}</div>`;
}

/**
 * What the SDK takes as the tool result: question text → choice, with
 * multi-select picks comma-joined. Sent alongside the display text.
 */
function answersMap(msg, quickLabel) {
  const qs = questionList(msg);
  if (quickLabel) return { [qs[0].question]: quickLabel };
  return Object.fromEntries(qs.map((q, i) => [q.question, (msg.picks?.[i] ?? []).join(', ')]));
}

/** The text shown on the answered card, and the fallback if answers can't be matched. */
function composeAnswers(msg) {
  const qs = questionList(msg);
  return qs.map((q, i) => `${q.question} → ${(msg.picks?.[i] ?? []).join(', ')}`).join('\n');
}

function questionHtml(msg) {
  const qs = questionList(msg);
  if (msg.decision) {
    // Per-question picks when this device answered; otherwise the echoed text.
    if (qs.length > 1 && msg.picks && msg.decision === 'answer' && msg.answer) {
      const parts = qs.map((q, i) => `<div class="perm-q">${questionHead(q)}
        <div class="perm-done">${escapeHtml(`You chose: ${(msg.picks[i] ?? []).join(', ')}`)}</div></div>`).join('');
      return `<div class="perm-card done">${parts}</div>`;
    }
    const label = msg.answer ? `You chose: ${msg.answer}` : (DECISION_LABEL[msg.decision] ?? msg.decision);
    return `<div class="perm-card done">${qs.map(questionHead).join('')}
      <div class="perm-done multiline">${escapeHtml(label)}</div></div>`;
  }
  const own = `<button class="perm-btn own" type="button" data-decision="answer" data-answer="">
      Let me answer in my own words
    </button>`;
  if (isQuickQuestion(msg)) {
    const opts = qs[0].options.map((o) => `<button class="perm-opt" type="button"
      data-decision="answer" data-answer="${escapeHtml(o.label)}">
      <b>${escapeHtml(o.label)}</b>${o.description ? `<span>${escapeHtml(o.description)}</span>` : ''}
    </button>`).join('');
    return `<div class="perm-card question">${questionHead(qs[0])}
    <div class="perm-opts">${opts}</div>${own}</div>`;
  }
  const blocks = qs.map((q, qi) => {
    const picked = msg.picks?.[qi] ?? [];
    const opts = q.options.map((o, oi) => `<button class="perm-opt${picked.includes(o.label) ? ' on' : ''}"
      type="button" data-action="pick" data-q="${qi}" data-o="${oi}"
      aria-pressed="${picked.includes(o.label)}">
      <b>${escapeHtml(o.label)}</b>${o.description ? `<span>${escapeHtml(o.description)}</span>` : ''}
    </button>`).join('');
    const hint = q.multiSelect ? '<div class="perm-hint">Choose any that apply</div>' : '';
    return `<div class="perm-q">${questionHead(q)}${hint}<div class="perm-opts">${opts}</div></div>`;
  }).join('');
  const ready = qs.every((_, i) => (msg.picks?.[i] ?? []).length);
  const count = qs.length > 1 ? `Send ${qs.length} answers` : 'Send answer';
  return `<div class="perm-card question">${blocks}
    <div class="perm-actions">
      <button class="perm-btn allow" type="button" data-decision="answer" data-compose="1"${ready ? '' : ' disabled'}>${count}</button>
    </div>${own}</div>`;
}

const PLAN_DECISION_LABEL = {
  allow: 'Approved',
  deny: 'Sent back — Claude will keep planning',
  timeout: 'Expired — not approved',
  cancelled: 'Cancelled — not approved',
};

/**
 * ExitPlanMode: the plan itself, rendered, with approve / keep-planning.
 *
 * The generic card showed a 300-character JSON excerpt of a plan that runs to
 * 25k characters, so there was nothing to review. "Always" is left off: it
 * would silently approve every later plan in the chat.
 */
/** Plan feedback travels in the same field as a question's answer; the server caps it there. */
const PLAN_FEEDBACK_MAX = 2000;

function planHtml(msg) {
  const body = msg.plan.trim()
    ? `<div class="perm-plan">${renderMarkdown(msg.plan)}</div>`
    : '<div class="perm-done">Claude sent no plan text. Ask for it in chat before approving.</div>';
  const head = '<div class="perm-kicker">Plan</div><div class="perm-head">Review Claude\'s plan</div>';
  if (msg.decision) {
    const label = PLAN_DECISION_LABEL[msg.decision] ?? msg.decision;
    const notes = msg.decision === 'deny' && msg.answer
      ? `<div class="perm-notes"><span>Your notes</span>${escapeHtml(msg.answer)}</div>` : '';
    return `<div class="perm-card plan done">${head}
      <details class="perm-plan-wrap"><summary>Show plan</summary>${body}</details>
      <div class="perm-done${msg.decision === 'allow' ? '' : ' deny'}">${escapeHtml(label)}</div>${notes}</div>`;
  }
  /*
   * "Keep planning" opens a notes box rather than sending at once: a bare
   * rejection only makes Claude ask what to change, costing a whole round trip.
   * The draft lives on the message so a repaint cannot wipe it mid-typing.
   */
  if (msg.revising) {
    return `<div class="perm-card plan">${head}${body}
    <label class="perm-feedback-label" for="planFeedback-${escapeHtml(msg.requestId ?? '')}">What should change?</label>
    <textarea class="perm-feedback" id="planFeedback-${escapeHtml(msg.requestId ?? '')}" rows="4"
      maxlength="${PLAN_FEEDBACK_MAX}" placeholder="Optional — leave blank and Claude will ask">${escapeHtml(msg.feedback ?? '')}</textarea>
    <div class="perm-actions">
      <button class="perm-btn allow" type="button" data-decision="deny" data-feedback="1">Send back</button>
      <button class="perm-btn" type="button" data-action="revise-cancel">Cancel</button>
    </div></div>`;
  }
  return `<div class="perm-card plan">${head}${body}
    <div class="perm-actions">
      <button class="perm-btn allow" type="button" data-decision="allow">Approve plan</button>
      <button class="perm-btn deny" type="button" data-action="revise">Keep planning</button>
    </div></div>`;
}

/** The permission prompt card. Buttons vanish once a decision is recorded. */
function permissionHtml(msg) {
  if (msg.question) return questionHtml(msg);
  if (typeof msg.plan === 'string') return planHtml(msg);
  const head = `<div class="perm-head">Allow <b>${escapeHtml(msg.toolName ?? 'tool')}</b>?</div>`;
  const detail = msg.input ? `<pre class="perm-input">${escapeHtml(msg.input)}</pre>` : '';
  if (msg.decision) {
    const label = DECISION_LABEL[msg.decision] ?? msg.decision;
    const denied = msg.decision !== 'allow' && msg.decision !== 'always';
    return `<div class="perm-card done">${head}${detail}
      <div class="perm-done${denied ? ' deny' : ''}">${escapeHtml(label)}</div></div>`;
  }
  return `<div class="perm-card">${head}${detail}
    <div class="perm-actions">
      <button class="perm-btn allow" type="button" data-decision="allow">Allow once</button>
      <button class="perm-btn always" type="button" data-decision="always">Always</button>
      <button class="perm-btn deny" type="button" data-decision="deny">Deny</button>
    </div></div>`;
}

const NOTE_LABEL = { skill: 'Skill loaded', session: 'From another session', system: 'System message' };

/**
 * Text the harness injected under the user role — a loaded skill's
 * instructions, a message from another session, an automatic continuation.
 * Collapsed and clearly labelled, never a user bubble: none of it was typed.
 */
function noteHtml(msg) {
  const label = NOTE_LABEL[msg.kind] ?? NOTE_LABEL.system;
  const name = msg.kind === 'session' ? '' : msg.name;
  return `<div class="note-card note-${escapeHtml(msg.kind ?? 'system')}">
    <button class="disclosure" type="button" aria-expanded="false">
      <span class="caret">&#9654;</span><b>${escapeHtml(label)}</b>${name ? `<span class="disclosure-latest">${escapeHtml(name)}</span>` : ''}
    </button><div class="disclosure-body" hidden><div class="note-body">${renderMarkdown(msg.text ?? '')}</div></div>
  </div>`;
}

function paintNode(node, msg) {
  if (msg.role === 'permission') {
    node.innerHTML = permissionHtml(msg);
    return;
  }
  if (msg.role === 'note') {
    // Keep the open/closed state across repaints of the same node.
    const open = node.querySelector('.disclosure')?.getAttribute('aria-expanded') === 'true';
    node.innerHTML = noteHtml(msg);
    if (open) {
      node.querySelector('.disclosure').setAttribute('aria-expanded', 'true');
      node.querySelector('.disclosure-body').hidden = false;
    }
    return;
  }
  const tools = node.querySelector('.tools');
  const think = node.querySelector('.think');
  const body = node.querySelector('.body');
  const actions = node.querySelector('.actions');
  const meta = node.querySelector('.meta');

  if (msg.tools?.length) {
    const n = msg.tools.length;
    const latest = msg.tools[n - 1];
    const details = msg.tools
      .map((t) => `<div class="tool-detail"><b>${escapeHtml(t.name)}</b>${
        t.full ? `<pre>${escapeHtml(t.full)}</pre>` : t.input ? `<pre>${escapeHtml(t.input)}</pre>` : ''
      }</div>`)
      .join('');
    tools.innerHTML = `<button class="disclosure tool-toggle" type="button" aria-expanded="false">
        <span class="caret">&#9654;</span>
        <b>${n} tool call${n === 1 ? '' : 's'}</b>
        <span class="disclosure-latest">${escapeHtml(latest.name)}${latest.input ? ` · ${escapeHtml(latest.input)}` : ''}</span>
      </button><div class="disclosure-body" hidden>${details}</div>`;
  } else {
    tools.innerHTML = '';
  }

  const agents = node.querySelector('.agents');
  if (agents) {
    agents.innerHTML = msg.agents?.length ? msg.agents.map(agentCardHtml).join('') : '';
  }

  if (msg.thinking) {
    // While thinking, show the reasoning live — it is the only sign of progress
    // during a long turn.
    think.innerHTML = `<div class="thinking"><i class="dot"></i>Thinking…</div>${
      msg.thinkText ? `<div class="think-live">${escapeHtml(msg.thinkText)}</div>` : ''
    }`;
    const live = think.querySelector('.think-live');
    if (live) live.scrollTop = live.scrollHeight;
  } else if (msg.thinkText) {
    think.innerHTML = `<button class="disclosure think-toggle" type="button" aria-expanded="false">
        <span class="caret">&#9654;</span>
        <b>Thought</b>
        <span class="disclosure-latest">${escapeHtml(oneLine(msg.thinkText))}</span>
      </button><div class="disclosure-body" hidden><div class="think-full">${
        renderMarkdown(msg.thinkText)
      }</div></div>`;
  } else {
    think.innerHTML = '';
  }

  if (msg.role === 'user') {
    body.innerHTML = renderMarkdown(msg.text, { breaks: true });
  } else {
    const html = renderMarkdown(msg.text);
    body.innerHTML = msg.streaming && msg.text ? `${html}<i class="cursor"></i>` : html;
  }

  // Copy the message as written (markdown source), for both sides of the turn.
  // Not while streaming: a half-written answer is not what you meant to copy.
  const copy = (msg.role === 'assistant' || msg.role === 'user') && msg.text && !msg.streaming
    ? `<button class="msg-copy" type="button" aria-label="Copy message">${COPY_ICON}<span>Copy</span></button>`
    : '';
  const stamp = formatStamp(msg.timestamp);
  const time = stamp ? `<time class="msg-time" datetime="${escapeHtml(msg.timestamp)}">${stamp}</time>` : '';
  actions.innerHTML = copy + time;

  if (!msg.meta) {
    meta.innerHTML = '';
  } else if (msg.denials?.length) {
    const rows = msg.denials
      .map((d) => {
        const detail = summariseInput(d.tool_input);
        return `<div class="denial"><b>${escapeHtml(d.tool_name ?? 'unknown tool')}</b>${detail ? `<span>${escapeHtml(detail)}</span>` : ''}</div>`;
      })
      .join('');
    meta.innerHTML = `<button class="disclosure deny-toggle" type="button" aria-expanded="false">
        <span class="caret">&#9654;</span>
        <b>${escapeHtml(msg.meta)}</b>
      </button><div class="disclosure-body" hidden>${rows}</div>`;
  } else {
    meta.innerHTML = `<span class="meta-txt${msg.metaDeny ? ' deny' : ''}">${escapeHtml(msg.meta)}</span>`;
  }
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

/**
 * "10:14AM 15 June 2026", in the phone's local time zone. Built by hand: an
 * en-AU Intl formatter gives "10:14 am", which is not the format asked for.
 */
function formatStamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const h = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${h % 12 || 12}:${mm}${h < 12 ? 'AM' : 'PM'} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

function buildNode(msg, index, c) {
  const node = document.createElement('div');
  node.className = `msg ${msg.role}${msg.steer ? ' steer' : ''}`;
  node.dataset.index = String(index);
  node.innerHTML = '<div class="tools"></div><div class="agents"></div><div class="think"></div><div class="body"></div><div class="actions"></div><div class="meta"></div>';
  el.transcript.appendChild(node);
  paintNode(node, msg);
  return node;
}

/** Repaint one message — a no-op for a conversation that isn't on screen. */
function paintAt(c, index) {
  if (c !== active()) { c.viewStale = true; return; }
  const node = nodes[index];
  if (node) paintNode(node, c.messages[index]);
  regroupTurn(c, index);
}

let paintTimer = null;
function paintSoon(c, index) {
  if (c !== active()) { c.viewStale = true; return; }   // background conversations mutate data only
  if (paintTimer) return;
  paintTimer = setTimeout(() => {
    paintTimer = null;
    paintAt(c, index);
    stickToBottom();
  }, 90);
}

function stickToBottom() {
  if (state.atBottom) el.transcript.scrollTop = el.transcript.scrollHeight;
}

function appendMessage(c, msg) {
  // A live message has no transcript time yet; stamp it with the phone's clock.
  // Reloading the chat replaces this with the time the transcript recorded.
  if (!msg.timestamp && (msg.role === 'user' || msg.role === 'assistant')) {
    msg.timestamp = new Date().toISOString();
  }
  c.messages.push(msg);
  if (c === active()) {
    // Indexed, not pushed: `nodes` is sparse at the front when a long chat is
    // windowed, so push would land at the wrong index.
    const i = c.messages.length - 1;
    nodes[i] = buildNode(msg, i, c);
    regroupTurn(c, i);
    stickToBottom();
  } else {
    c.viewStale = true;
  }
  return msg;
}

/*
 * Switching back to a chat reattaches the transcript it left (v72) instead of
 * rebuilding every node through the markdown renderer — measured 247 ms for a
 * long chat at 4x CPU throttle. A chat that changed while off screen
 * (`viewStale`, set wherever painting is skipped for a background chat) or
 * whose message list was replaced is rebuilt as before.
 */
function stashView(c) {
  if (!c?.messages.length || !nodes.length) return;
  // v75: read the position BEFORE emptying the scroller. Emptying it clamps
  // scrollTop to 0, so since v72 every chat you left mid-thread came back at
  // the top. Measured from geometry, not state.atBottom, which a scroll event
  // updates late.
  const t = el.transcript;
  const scrollTop = t.scrollTop;
  const atBottom = t.scrollHeight - scrollTop - t.clientHeight < 60;
  const frag = document.createDocumentFragment();
  while (t.firstChild) frag.appendChild(t.firstChild);
  c.view = { frag, nodes, messages: c.messages, len: c.messages.length, scrollTop, atBottom };
  c.viewStale = false;
  nodes = [];
}

function restoreView(c) {
  const v = c?.view;
  if (!v) return false;
  c.view = null;
  if (c.viewStale || v.messages !== c.messages || v.len !== c.messages.length) return false;
  el.transcript.replaceChildren(v.frag);
  nodes = v.nodes;
  regroupTurn(c, c.messages.length - 1);   // live state may have moved on
  settleScroll(c, v);
  return true;
}

/*
 * v75: where a chat opens. A question waiting on you → its card. A reply you
 * haven't read → the start of it (the bottom if it fits on screen). Otherwise
 * where you left it, or the bottom. `c.landing` is set by switchTo.
 *
 * Applied now and again over the next moments — after layout, after fonts,
 * after the header and composer settle, and when the server's copy replaces
 * the device copy (revalidateSession) — because each of those moves content
 * after the first set. Stops the moment you touch the transcript, so it never
 * fights you. Before each set, momentum scrolling is stopped: iOS ignores a
 * programmatic scrollTop mid-fling and can leave the view past the end of a
 * shorter chat, showing nothing until you scroll (inference; matches the
 * "empty until I scroll up" report, not reproduced in WebKit).
 */
let settling = null;

function offsetIn(node) {
  return node.getBoundingClientRect().top - el.transcript.getBoundingClientRect().top + el.transcript.scrollTop;
}

/** The first thing Claude said after your last message: where an unread reply starts. */
function replyStart(c) {
  let u = -1;
  for (let i = c.messages.length - 1; i >= 0; i -= 1) {
    const m = c.messages[i];
    if (m.role === 'user' && !m.steer) { u = i; break; }
  }
  for (let i = u + 1; i < c.messages.length; i += 1) {
    const m = c.messages[i];
    if (m.role === 'assistant' && m.text?.trim() && nodes[i]?.isConnected) return nodes[i];
  }
  return u >= 0 && nodes[u]?.isConnected ? nodes[u] : null;
}

function landingTop(c, saved) {
  const until = c.landingUntil ?? 0;
  if (c.landing && Date.now() < until) {
    const n = c.landing === 'prompt' ? promptTarget(c) : replyStart(c);
    if (n?.isConnected) return offsetIn(n) - TURN_OFFSET;
  }
  if (saved && !saved.atBottom) return saved.scrollTop;
  return Infinity;
}

function stopMomentum(t) {
  t.style.overflowY = 'hidden';
  void t.offsetHeight;
  t.style.overflowY = '';
}

function settleScroll(c, saved = null) {
  const t = el.transcript;
  const token = {};
  settling = token;
  const apply = () => {
    if (settling !== token || c !== active()) return;
    const max = Math.max(0, t.scrollHeight - t.clientHeight);
    const y = Math.max(0, Math.min(landingTop(c, saved), max));
    if (Math.abs(t.scrollTop - y) > 1) t.scrollTop = y;
    state.atBottom = max - y < 60;
    el.jumpBtn.hidden = state.atBottom;
  };
  stopMomentum(t);
  apply();
  requestAnimationFrame(() => { apply(); requestAnimationFrame(apply); });
  document.fonts?.ready.then(apply);
  setTimeout(apply, 350);
  setTimeout(() => { apply(); if (settling === token) settling = null; }, 1200);
}

// Any touch, wheel or key in the transcript ends settling: your scroll wins.
for (const ev of ['touchstart', 'wheel', 'pointerdown', 'keydown']) {
  el.transcript.addEventListener(ev, () => {
    settling = null;
    const c = active();
    if (c) c.landing = null;   // a later rebuild (server copy) mustn't jump you back
  }, { passive: true });
}

/*
 * v80: quick tips for the message box, in place of the old landing splash.
 * v81: a popup, not always on screen (tiring once you know them) — a blank chat shows only a "Quick tips" link,
 * and the ⋯ menu opens them in any chat. v86: one send key everywhere.
 * v87: Tab and leaving a code block.
 */
function tipsHtml() {
  const tips = [
    ['/', 'Commands and skills. <code>/context</code> shows what fills the context window.'],
    ['@', 'Reference a workspace file. Folders open as you type.'],
    ['+', 'Attach files or images — or paste an image straight in.'],
    ['**', 'Markdown styles as you type: <code>**bold**</code>, <code>- [ ]</code> tasks, <code>&gt; [!note]</code> callouts.'],
    ['⇧ ↵', phone ? 'Return adds a line; the send button sends.' : 'Return adds a line. On a keyboard, Shift+Return or Ctrl+Return sends; on the on-screen keyboard, the send button does.'],
    ['⇥', 'Tab nests a list item, Shift+Tab brings it back. Down arrow or a tap below leaves a code block.'],
    ['…', 'Type while Claude works to steer the current turn.'],
    ['%', 'Once a chat is going, tap “% context” up top to continue in a new chat or save a handover.'],
  ];
  return `<div class="landing-head">Quick tips</div>
      <ul class="landing-tips">${tips.map(([k, t]) => `<li><kbd>${escapeHtml(k)}</kbd><span>${t}</span></li>`).join('')}</ul>`;
}

function landingHtml() {
  return `<div class="landing"><button class="tips-link" type="button" data-tips aria-haspopup="dialog">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.2a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6M12 17h.01"/></svg>Quick tips</button></div>`;
}

/** Opens or closes the tips card, which sits where the / and @ menus do. */
function setTipsPop(open) {
  const pop = $('tipsPop');
  if (open) pop.innerHTML = tipsHtml();
  pop.hidden = !open;
  for (const b of document.querySelectorAll('[data-tips]')) b.setAttribute('aria-expanded', String(open));
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-tips], #tipsBtn')) { setTipsPop($('tipsPop').hidden); return; }
  if (!$('tipsPop').hidden && !e.target.closest('#tipsPop')) setTipsPop(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('tipsPop').hidden) setTipsPop(false);
});
// Typing means you've got what you came for; it also makes way for the / and @ menus.
$('composer').addEventListener('input', () => { if (!$('tipsPop').hidden) setTipsPop(false); });

function renderActive({ land = true } = {}) {
  const c = active();
  paintFolder(c);
  if (restoreView(c)) return;
  nodes = [];
  el.transcript.innerHTML = '';
  if (!c || !c.messages.length) {
    el.transcript.innerHTML = landingHtml();
    return;
  }
  /*
   * Only the tail is built. Every node runs the markdown renderer, so a long
   * chat cost a visible pause on switching — measured 1,654 messages in one
   * chat, while the server returned the whole transcript in 0.15s. The delay
   * was never the fetch.
   *
   * `nodes` stays indexed by MESSAGE index, sparse at the front, because
   * paintAt() and the click handlers address messages by that index.
   */
  const from = Math.max(0, Math.min(c.renderFrom ?? Infinity,
    c.messages.length - RENDER_WINDOW));
  c.renderFrom = from;

  if (from > 0) {
    const earlier = document.createElement('button');
    earlier.className = 'load-earlier';
    earlier.type = 'button';
    earlier.textContent = `Show ${from} earlier message${from === 1 ? '' : 's'}`;
    earlier.addEventListener('click', () => {
      // Keep the reading position: grow upward, then restore the offset.
      const before = el.transcript.scrollHeight - el.transcript.scrollTop;
      c.renderFrom = Math.max(0, from - RENDER_WINDOW);
      renderActive({ land: false });
      el.transcript.scrollTop = el.transcript.scrollHeight - before;
    });
    el.transcript.appendChild(earlier);
  }

  for (let i = from; i < c.messages.length; i += 1) {
    nodes[i] = buildNode(c.messages[i], i, c);
  }
  regroupAll(c);
  if (land) settleScroll(c);
  else settling = null;
}

/* ---------------- work log: one line per turn ---------------- */

/*
 * v68. A turn is your message and everything after it up to your next one.
 * Each API request is its own assistant message, so a long agentic turn is
 * many bubbles of tool calls, reasoning and narration before the answer. All
 * of that folds into one line — "Worked 1m 12s · 3 reads · 2 edits" — and the
 * answer reads on its own. Tapping the line opens the working, exactly as it
 * rendered before (the same nodes, just shown).
 *
 * Never folded: a permission prompt or question still waiting on you. It is
 * the one thing in the working that needs you.
 *
 * Grouping is DOM-only: messages and `nodes` are untouched, so paintAt(),
 * the click handlers and jumpTurn() address messages exactly as before.
 */
const TOOL_KIND = {
  Read: 'read', NotebookRead: 'read',
  Glob: 'search', Grep: 'search', LS: 'search', ToolSearch: 'search',
  Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Bash: 'command', BashOutput: 'command', KillShell: 'command', KillBash: 'command',
  WebFetch: 'web', WebSearch: 'web',
  Task: 'agent', Agent: 'agent',
  TaskCreate: null, TaskUpdate: null, TaskList: null, TaskGet: null, TodoWrite: null, Skill: null,
};
const KIND_WORDS = {
  read: ['read', 'reads'], search: ['search', 'searches'], edit: ['edit', 'edits'],
  command: ['command', 'commands'], web: ['web lookup', 'web lookups'],
  agent: ['agent', 'agents'], other: ['tool call', 'tool calls'],
};
const KIND_ORDER = ['read', 'search', 'edit', 'command', 'web', 'agent', 'other'];

function toolKind(name = '') {
  if (name in TOOL_KIND) return TOOL_KIND[name];
  return 'other';
}

function isTurnStart(m) { return m?.role === 'user'; }

function formatDuration(ms) {
  if (!(ms > 0)) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The latest thing the turn did, for the live log line and the status strip. */
function liveLabel(c, from, to) {
  for (let i = to - 1; i > from; i -= 1) {
    const m = c.messages[i];
    if (m?.role !== 'assistant') continue;
    if (m.thinking && !m.tools?.length && !m.text) return 'thinking';
    const tl = m.tools?.[m.tools.length - 1];
    if (tl) return `${tl.name}${tl.input ? ` · ${oneLine(tl.input)}` : ''}`;
    if (m.text) return 'writing';
  }
  return 'starting';
}

/** Summary of a turn's working: counts by kind, and how long it took. */
function turnSummary(c, from, to) {
  const counts = {};
  const files = new Set();
  let agents = 0;
  for (let i = from + 1; i < to; i += 1) {
    const m = c.messages[i];
    if (m?.role !== 'assistant') continue;
    for (const tl of m.tools ?? []) {
      const k = toolKind(tl.name);
      if (!k || k === 'agent') continue;
      if (k === 'edit') { files.add(tl.input || `#${files.size}`); continue; }
      counts[k] = (counts[k] ?? 0) + 1;
    }
    agents += m.agents?.length ?? 0;
  }
  if (files.size) counts.edit = files.size;
  if (agents) counts.agent = agents;
  const parts = KIND_ORDER.filter((k) => counts[k])
    .map((k) => `${counts[k]} ${KIND_WORDS[k][counts[k] === 1 ? 0 : 1]}`);
  const start = Date.parse(c.messages[from]?.timestamp ?? '');
  let end = NaN;
  for (let i = to - 1; i > from && Number.isNaN(end); i -= 1) end = Date.parse(c.messages[i]?.timestamp ?? '');
  return { parts, took: formatDuration(end - start) };
}

function regroupAll(c) {
  if (c !== active()) { c.viewStale = true; return; }
  let start = c.renderFrom ?? 0;
  while (start > 0 && !isTurnStart(c.messages[start])) start -= 1;
  for (let i = start; i < c.messages.length; i += 1) {
    if (i === start || isTurnStart(c.messages[i])) groupTurnAt(c, i);
  }
}

/** Regroup the turn containing message `index`. */
function regroupTurn(c, index) {
  if (c !== active()) { c.viewStale = true; return; }
  let s = Math.min(index, c.messages.length - 1);
  while (s > 0 && !isTurnStart(c.messages[s])) s -= 1;
  groupTurnAt(c, s);
}

function groupTurnAt(c, s) {
  let e = s + 1;
  while (e < c.messages.length && !isTurnStart(c.messages[e])) e += 1;
  // A chat that opens with Claude (no user message first) still groups.
  const first = isTurnStart(c.messages[s]) ? s + 1 : s;
  const members = [];
  for (let i = first; i < e; i += 1) if (nodes[i]) members.push(i);

  /*
   * Everything Claude *says* stays visible; only the work around it folds.
   * v68 kept just the turn's last text and folded the rest into the log, which
   * hid instructions written mid-turn (measured v71: 262 of the last 40
   * chats' turns hid text, 44 of them over 300 characters). `said` holds every
   * message with text; each shows its prose with its own tools collapsed.
   */
  const said = new Set();
  for (let i = first; i < e; i += 1) {
    const m = c.messages[i];
    if (m?.role === 'assistant' && m.text?.trim()) said.add(i);
  }

  // `current` covers the instant between send and the stream starting.
  const live = Boolean(c.streaming || c.current) && e === c.messages.length;
  const work = members.filter((i) => !said.has(i));
  const hasWork = work.length > 0 || [...said].some((i) => {
    const a = c.messages[i];
    return Boolean(a.tools?.length || a.agents?.length || a.thinkText);
  });

  let log = el.transcript.querySelector(`.worklog[data-turn="${s}"]`);
  if (!hasWork) {
    log?.remove();
    for (const i of members) nodes[i].classList.remove('work-hidden', 'work-open', 'answer', 'log-closed');
    return;
  }

  const open = c.openTurns?.has(s) ?? false;
  if (!log) {
    log = document.createElement('button');
    log.type = 'button';
    log.className = 'worklog';
    log.dataset.turn = String(s);
  }
  const anchor = nodes[members[0]];
  if (anchor && log.nextSibling !== anchor) anchor.before(log);

  const { parts, took } = turnSummary(c, isTurnStart(c.messages[s]) ? s : s - 1, e);
  log.classList.toggle('wl-live', live);
  log.setAttribute('aria-expanded', String(open));
  const waiting = members.some((i) => c.messages[i]?.role === 'permission' && !c.messages[i].decision);
  if (live) {
    log.innerHTML = `<i class="wl-dot" aria-hidden="true"></i><b>${waiting ? 'Waiting on you' : 'Working'}</b><span class="wl-parts">${
      escapeHtml(waiting ? '' : liveLabel(c, s, e))}</span><span class="wl-rule"></span><span class="wl-caret" aria-hidden="true">&#9656;</span>`;
  } else {
    const head = took ? `Worked ${took}` : 'Worked';
    log.innerHTML = `<b>${escapeHtml(head)}</b><span class="wl-parts">${
      escapeHtml(parts.length ? `· ${parts.join(' · ')}` : '')}</span><span class="wl-rule"></span><span class="wl-caret" aria-hidden="true">&#9656;</span>`;
  }

  for (const i of members) {
    const node = nodes[i];
    const m = c.messages[i];
    const pending = m?.role === 'permission' && !m.decision;
    const text = said.has(i);
    node.classList.toggle('answer', text);
    node.classList.toggle('log-closed', text && !open);
    node.classList.toggle('work-hidden', !text && !open && !pending);
    node.classList.toggle('work-open', !text && open);
  }
  if (c === active() && inspectorOpen('activity') && e === c.messages.length) renderActivityPane();
  if (e === c.messages.length) paintStatusStrip(c);
}

el.transcript.addEventListener('click', (e) => {
  const log = e.target.closest('.worklog');
  const c = active();
  if (!log || !c) return;
  const s = Number(log.dataset.turn);
  c.openTurns ??= new Set();
  if (c.openTurns.has(s)) c.openTurns.delete(s); else c.openTurns.add(s);
  groupTurnAt(c, s);
});

/*
 * How many messages to draw on opening a chat. Enough that most conversations
 * render whole, small enough that the longest ones open immediately.
 */
const RENDER_WINDOW = 60;

/* ---------------- stream handling ---------------- */

function startAssistant(c) {
  // A placeholder is created the instant you hit send so the UI reacts before
  // the first stream event (~1-3s later). Reuse it rather than stacking a
  // second empty bubble when message_start finally arrives.
  if (c.current && !c.current.text && !c.current.tools.length) {
    c.current.thinking = true;
    paintAt(c, c.currentIndex);
    return;
  }
  c.current = { role: 'assistant', text: '', tools: [], thinking: true, streaming: true };
  appendMessage(c, c.current);
  c.currentIndex = c.messages.length - 1;
}

function ensureAssistant(c) {
  if (!c.current) startAssistant(c);
  return c.current;
}

function handleClaude(c, o) {
  if (o.type === 'rate_limit_event') {
    recordRateLimit(o.rate_limit_info);
    return;
  }

  // Anything a subagent emits is tagged with the Agent call that spawned it.
  // It must be intercepted before the normal branches, which would otherwise
  // attribute the subagent's tools and text to the parent's current bubble.
  if (o.parent_tool_use_id) {
    if (o.type === 'assistant') handleSubagent(c, o);
    return;
  }

  if (o.type === 'system') {
    if (o.subtype === 'init') {
      // A second init arrives when a subagent finishes. Re-caching is harmless,
      // but only the first carries the session's own slash commands.
      if (!state.initInfo) cacheSlashCommands(o);
      state.initInfo = o;
      updateInfoPanel();
      refreshAgentOptions();
    } else if (o.subtype?.startsWith('task_')) {
      handleTaskEvent(c, o);
    }
    return;
  }

  if (o.type === 'stream_event') {
    const ev = o.event;
    if (!ev) return;

    if (ev.type === 'message_start') {
      startAssistant(c);
    } else if (ev.type === 'content_block_start') {
      const block = ev.content_block;
      const msg = ensureAssistant(c);
      if (block?.type === 'tool_use') {
        msg.tools.push({ id: block.id, name: block.name, input: null });
        msg.thinking = false;
        if (isAgentTool(block.name)) openAgentCard(c, block.id, msg, c.currentIndex, null);
        paintAt(c, c.currentIndex);
        if (c === active()) stickToBottom();
      } else if (block?.type === 'thinking') {
        msg.thinking = true;
        paintAt(c, c.currentIndex);
      }
    } else if (ev.type === 'content_block_delta') {
      if (ev.delta?.type === 'text_delta') {
        const msg = ensureAssistant(c);
        if (msg.thinking) { msg.thinking = false; paintAt(c, c.currentIndex); }
        msg.text += ev.delta.text;
        paintSoon(c, c.currentIndex);
      } else if (ev.delta?.type === 'thinking_delta') {
        // Reasoning was previously discarded, leaving only a pulsing dot. At
        // xhigh effort that is the bulk of the model's work.
        const msg = ensureAssistant(c);
        msg.thinkText = (msg.thinkText ?? '') + (ev.delta.thinking ?? '');
        paintSoon(c, c.currentIndex);
      }
    } else if (ev.type === 'message_stop') {
      if (c.current) {
        c.current.streaming = false;
        c.current.thinking = false;
        paintAt(c, c.currentIndex);
      }
    }
    return;
  }

  if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
    /*
     * One `assistant` message per API request, so its usage IS the context the
     * model is carrying right now. Captured before the early returns below: the
     * final message of a turn is usually text-only and would otherwise be
     * skipped, leaving an earlier and smaller figure. Subagent traffic never
     * reaches here — it is diverted above by `parent_tool_use_id`.
     */
    /*
     * v79: a local slash command (/context, /usage…) is answered by Claude
     * Code itself as ONE whole message from model "<synthetic>", with no
     * stream deltas — which is all this view built text from, so the answer
     * never showed. Render it whole. API errors arrive the same way.
     */
    if (o.message.model === '<synthetic>') {
      const said = o.message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      if (said && said !== 'No response requested.') {
        const msg = ensureAssistant(c);
        msg.text = msg.text ? `${msg.text}\n\n${said}` : said;
        msg.streaming = false;
        msg.thinking = false;
        paintAt(c, c.currentIndex);
        if (c === active()) stickToBottom();
      }
      return;
    }
    if (o.message.usage) c.lastMsgUsage = o.message.usage;
    // Claude changed its own task list; the Claude's plan section follows.
    if (o.message.content.some((b) => b?.type === 'tool_use' && (TODO_TOOLS.has(b.name) || String(b.name).startsWith('mcp__steps__')))) scheduleTodoRefresh(c);
    const msg = c.current;
    if (!msg) return;
    const uses = o.message.content.filter((b) => b?.type === 'tool_use');
    if (!uses.length) return;
    /*
     * Merge, never replace. The SDK sends one `assistant` snapshot per content
     * block, not a cumulative one: a request that calls Bash twice arrives as
     * two snapshots of the same message id, the second holding only the
     * second call. Replacing the list dropped every earlier call from the live
     * view until a reload (traced 2026-10-03; the bug predates v68, which made
     * it visible by counting tool calls in the work log).
     */
    for (const b of uses) {
      const entry = msg.tools.find((tl) => tl.id === b.id)
        ?? msg.tools.find((tl) => !tl.id && tl.name === b.name && tl.input == null);
      const filled = { id: b.id, name: b.name, input: summariseInput(b.input), full: fullInput(b.input) };
      if (entry) Object.assign(entry, filled);
      else msg.tools.push(filled);
    }
    if (c === active()) paintFolder(c);
    // The snapshot is the first place the Agent call's arguments appear, so the
    // card's type and description come from here rather than content_block_start.
    for (const b of uses) {
      if (!isAgentTool(b.name)) continue;
      openAgentCard(c, b.id, msg, c.currentIndex, b.input);
      touchAgent(c, b.id, (card) => {
        card.type = b.input?.subagent_type ?? card.type;
        card.description = b.input?.description ?? card.description;
        card.prompt = b.input?.prompt ?? card.prompt;
      });
    }
    paintAt(c, c.currentIndex);
    return;
  }

  if (o.type === 'result') finishRun(c, o);
}

function finishRun(c, result) {
  scheduleTodoRefresh(c);
  // Context and model for the header line.
  /*
   * Pick the model that actually carried the conversation — the one with the
   * most context — and take BOTH the usage and the window from that same
   * entry.
   *
   * Taking the first entry with a contextWindow was wrong: a subagent run puts
   * Haiku (200k) alongside the conversation's Sonnet (1M), and dividing real
   * usage by the smaller window inflated the figure roughly fivefold, reading
   * as "100% context" on a barely-used session.
   */
  /*
   * `modelUsage` is CUMULATIVE for the whole session, not the context size.
   * Its `cacheReadInputTokens` adds up every cache read of every turn, so a
   * long chat reported wildly more than the window: measured on a 1,847-turn
   * session, 749,130,642 cumulative against a real context of 589,147 — 1,271x.
   *
   * The context size is the LAST message's usage, which is what `result.usage`
   * carries. `modelUsage` is still the right place to read the window itself,
   * since that is a property of the model rather than an accumulator.
   */
  const modelUsage = result.modelUsage ?? {};
  const spendOf = (u) => (u?.inputTokens ?? 0)
    + (u?.cacheReadInputTokens ?? 0)
    + (u?.cacheCreationInputTokens ?? 0);

  // The model that carried the conversation, not a subagent's Haiku.
  const primary = Object.entries(modelUsage)
    .filter(([, u]) => u?.contextWindow)
    .sort((a, b) => spendOf(b[1]) - spendOf(a[1]))[0];

  /*
   * NOT `result.usage`. That was the v34 fix and it was wrong: `result.usage` is
   * cumulative across every API request in the turn. Measured on a turn with two
   * distinct requests of 28,657 and 46,458: result.usage reported 75,115 — their
   * exact sum — against a true context of 46,458. On this project's tool-heavy
   * chat (~16 requests at ~600k each) it displayed 9.8M / 978%.
   *
   * The last assistant message's usage matches the transcript-derived figure the
   * server serves on open, so both paths now agree.
   */
  const u = c.lastMsgUsage ?? {};
  const used = (u.input_tokens ?? 0)
    + (u.cache_read_input_tokens ?? 0)
    + (u.cache_creation_input_tokens ?? 0);

  if (primary) {
    const [modelName, mu] = primary;
    c.lastModel = modelName;
    if (used > 0) {
      c.context = { used, window: mu.contextWindow, model: modelName };
      state.lastUsage = c.context;
    }
    if (c === active()) { updateHeaderMeta(); updateRunBar(); }
  }

  /*
   * A turn that spawns a subagent emits more than one `result` record: one when
   * the parent yields to the subagent, one when it finally answers. They are
   * not duplicates — the first carries the subagent's permission denials and
   * its own leg's duration, the second carries `permission_denials: []`.
   *
   * Overwriting on each record therefore lost the denial text while leaving the
   * meta line flagged red, and reported only the last leg's duration. Denials
   * accumulate across the run, deduplicated by tool_use_id; durations sum.
   */
  for (const d of result.permission_denials ?? []) {
    // Answers now return as a real tool result, but "in my own words" (and a
    // reply from an older client) still travels through the deny channel. It
    // isn't a denial, and counting it would turn the meta line red.
    if (d.tool_name === 'AskUserQuestion') continue;
    if (!c.runDenials.some((seen) => seen.tool_use_id === d.tool_use_id)) c.runDenials.push(d);
  }
  if (typeof result.duration_ms === 'number') c.runDurationMs += result.duration_ms;

  const msg = c.current;
  if (msg) {
    msg.streaming = false;
    msg.thinking = false;
    const bits = [];
    if (typeof result.total_cost_usd === 'number') bits.push(`$${result.total_cost_usd.toFixed(4)}`);
    if (c.runDurationMs) bits.push(`${(c.runDurationMs / 1000).toFixed(1)}s`);
    const denials = c.runDenials;
    msg.denials = denials;
    msg.metaDeny = denials.length > 0;
    if (denials.length) {
      bits.push(`${denials.length} permission ${denials.length === 1 ? 'denial' : 'denials'}`);
    }
    if (result.is_error) { bits.push('error'); msg.metaDeny = true; }
    msg.meta = bits.join(' · ');
    paintAt(c, c.currentIndex);
  }
  // Bind the session to THIS conversation only. Writing it anywhere global is
  // what previously misrouted the next message after a chat switch.
  if (result.session_id) rekey(c, result.session_id);
}

/* ---------------- run status signals ---------------- */

/*
 * One derived state drives every status signal, so the header tint, the blur
 * and the alert can never disagree with each other or with the send button.
 *
 * `waiting` outranks `working`: a turn with an unanswered permission prompt is
 * technically still running, but nothing moves until the user acts, and that is
 * what they need told.
 */
function runStatus(c = active()) {
  if (!c) return 'idle';
  if (c.messages.some((m) => m.role === 'permission' && !m.decision)) return 'waiting';
  if (c.streaming || c.reconnecting || c.bg?.promoted) return 'working';
  // Claude has replied but an agent it launched is still going.
  if (c.bgTasks?.length || c.bg) return 'agent';
  return 'idle';
}

const STATUS_PREFS_KEY = 'aaa.status';
const DEFAULT_STATUS_PREFS = { enabled: true, tint: true, blur: false, alert: false, autoScroll: true };

function loadStatusPrefs() {
  try {
    return { ...DEFAULT_STATUS_PREFS, ...JSON.parse(localStorage.getItem(STATUS_PREFS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_STATUS_PREFS };
  }
}

/*
 * Shared across devices through /api/ui-state (localStorage is the offline
 * copy). They only change what the screen looks like, so syncing them never
 * changes what the server sends on a device's behalf.
 */
let statusPrefs = loadStatusPrefs();

function saveStatusPrefs() {
  try { localStorage.setItem(STATUS_PREFS_KEY, JSON.stringify(statusPrefs)); } catch { /* private mode */ }
  pushPrefs({ status: { ...statusPrefs } });
}

/** Applies the whole signal set for the active conversation. */
function applyStatus() {
  const c = active();
  const status = runStatus(c);
  paintBgBanner(c);
  const on = statusPrefs.enabled;

  document.documentElement.dataset.status = on && statusPrefs.tint ? status : 'off';
  const blurred = on && statusPrefs.blur && status === 'working' && !c?.peek;
  el.transcript.classList.toggle('blurred', blurred);
  el.blurCard.hidden = !blurred;
  paintStatusStrip(c, status);

  // The alert fires on the EDGE into a resting state, not on every repaint —
  // otherwise it would reappear each time a token arrived.
  const prev = c?.lastStatus;
  if (c) c.lastStatus = status;

  // Land on the reply, not the bottom of it. Independent of the status-signal
  // switches: it is a reading aid, not a signal.
  if (statusPrefs.autoScroll && status === 'idle' && prev === 'working') scrollToNode(replyTarget(c));

  if (!on || !statusPrefs.alert || !c) { hideStatusAlert(); return; }

  if (status === 'waiting' && prev !== 'waiting') {
    showStatusAlert('Action required', 'Claude is waiting on you.', false, promptTarget(c) ? 'prompt' : null);
  } else if (status === 'idle' && prev === 'working') {
    // Never cover a field you are typing in. "Let me answer in my own words"
    // focuses the composer, then Claude asks in plain text and ends the turn
    // seconds later, so the overlay landed on top of every such answer. The
    // header tint still marks the change; action-required still interrupts,
    // because a new prompt needs you even mid-sentence.
    if (isTyping()) hideStatusAlert();
    else showStatusAlert('Done', 'Claude has finished.', true, replyTarget(c) ? 'reply' : null);
  } else if (status === 'working') {
    hideStatusAlert();
  }
}

/*
 * v73: the status strip — a flat line on the composer's top edge, replacing
 * v68's floating black pill (jarring). The transcript's live work-log
 * line and the stop button already say "working" while you can see them, so
 * the strip shows only when the thing it points at is off-screen: the live
 * line while working, the unanswered prompt while waiting. Tapping it goes to
 * the prompt, or opens the Activity pane. Off with "Show run status".
 */
function stripTarget(c, status) {
  if (status === 'waiting') return promptTarget(c);
  return el.transcript.querySelector('.worklog.wl-live') ?? nodes[nodes.length - 1] ?? null;
}

/** -1 above the visible transcript, 1 below it, 0 on screen (or nothing to point at). */
function offscreen(node) {
  if (!node?.isConnected) return 0;
  const v = el.transcript.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  if (r.bottom < v.top + 8) return -1;
  if (r.top > v.bottom - 8) return 1;
  return 0;
}

function paintStatusStrip(c = active(), status = runStatus(c)) {
  const strip = el.statusStrip;
  if (!strip) return;
  // Working and at the bottom: the streaming reply itself is in view, even
  // when a long turn has pushed its live line off the top.
  const watching = status !== 'waiting' && state.atBottom;
  const where = c && c === active() && !watching ? offscreen(stripTarget(c, status)) : 0;
  if (!c || c !== active() || !statusPrefs.enabled || status === 'idle' || !where
      || (statusPrefs.blur && status === 'working' && !c.peek)) {
    strip.hidden = true;
    el.transcriptWrap.classList.remove('has-strip');
    return;
  }
  const arrow = where < 0 ? '↑' : '↓';
  let text;
  if (status === 'waiting') text = `Claude is waiting on you · Answer ${arrow}`;
  else if (status === 'agent') text = bgLabel(c).replace(/^./, (ch) => ch.toUpperCase());
  else {
    let s = c.messages.length - 1;
    while (s > 0 && !isTurnStart(c.messages[s])) s -= 1;
    text = `Working · ${liveLabel(c, s, c.messages.length)}`;
  }
  strip.classList.toggle('waiting', status === 'waiting');
  strip.dataset.status = status;
  el.statusText.textContent = text;
  strip.hidden = false;
  el.transcriptWrap.classList.add('has-strip');
}

el.statusStrip.addEventListener('click', () => {
  if (el.statusStrip.dataset.status === 'waiting') scrollToNode(promptTarget());
  else openTodoSheet('activity');
});

// Scrolling brings the live line or prompt into or out of view.
let stripFrame = 0;
el.transcript.addEventListener('scroll', () => {
  if (stripFrame) return;
  stripFrame = requestAnimationFrame(() => { stripFrame = 0; paintStatusStrip(); });
}, { passive: true });

let alertTimer = null;

/** A text field has focus: the composer, plan notes, a rename or search box. */
function isTyping() {
  const a = document.activeElement;
  if (!a || a === document.body) return false;
  return a.tagName === 'TEXTAREA' || a.isContentEditable
    || (a.tagName === 'INPUT' && ['text', 'search', ''].includes(a.type ?? ''));
}

const JUMP_LABEL = { reply: 'Read reply', prompt: 'Go to prompt' };

/**
 * `autoHide` is false for anything needing action — that must not vanish.
 * `jump` ('reply' or 'prompt') offers a button that scrolls to it; a
 * self-hiding alert with one stays up longer so there is time to reach for it.
 */
function showStatusAlert(title, body, autoHide, jump = null) {
  clearTimeout(alertTimer);
  const box = $('statusAlert');
  $('statusAlertTitle').textContent = title;
  $('statusAlertBody').textContent = body;
  const jumpBtn = $('statusAlertJump');
  jumpBtn.hidden = !JUMP_LABEL[jump];
  jumpBtn.textContent = JUMP_LABEL[jump] ?? '';
  box.dataset.jump = jump ?? '';
  box.classList.toggle('need', !autoHide);
  box.hidden = false;
  if (autoHide) alertTimer = setTimeout(hideStatusAlert, jump ? 8000 : 4000);
}

/*
 * Where the human-readable reply starts: the text of the LAST assistant bubble
 * after your last message. Each API request is its own bubble, and every
 * bubble before the last one is the working-out — tool calls, reasoning and
 * narration between them. Aim at the text body, not the bubble top, so the
 * final bubble's own tool strip or reasoning (if it has one) is skipped too.
 *
 * Resolved on tap rather than when the alert appears: a chat re-read from
 * disk after a dropped stream rebuilds its bubbles, and the old node is gone.
 */
function replyTarget(c = active()) {
  if (!c) return null;
  for (let i = c.messages.length - 1; i >= 0; i -= 1) {
    const m = c.messages[i];
    if (m.role === 'user' && !m.steer) return null;
    if (m.role === 'assistant' && m.text?.trim()) return nodes[i]?.querySelector('.body') ?? null;
  }
  return null;
}

/**
 * The prompt holding the turn up: the OLDEST unanswered card, since the SDK
 * asks one at a time and a later card cannot proceed until that one is done.
 * Aimed at the card's top, so a long plan is read from its heading.
 */
function promptTarget(c = active()) {
  if (!c) return null;
  const i = c.messages.findIndex((m) => m.role === 'permission' && !m.decision);
  return i >= 0 ? nodes[i] ?? null : null;
}

/** The alert's jump button. Targets are re-resolved on tap, for the reason given at replyTarget. */
function jumpFromAlert() {
  const kind = $('statusAlert').dataset.jump;
  scrollToNode(kind === 'prompt' ? promptTarget() : kind === 'reply' ? replyTarget() : null);
}

function scrollToNode(target) {
  if (!target) return;
  const top = target.getBoundingClientRect().top
    - el.transcript.getBoundingClientRect().top + el.transcript.scrollTop;
  // Same bookkeeping as jumpTurn: off the bottom, so streaming won't yank it back.
  state.atBottom = false;
  el.jumpBtn.hidden = false;
  el.transcript.scrollTo({ top: Math.max(0, top - TURN_OFFSET), behavior: 'smooth' });
}

function hideStatusAlert() {
  clearTimeout(alertTimer);
  const box = $('statusAlert');
  if (box) box.hidden = true;
}

function setStreamingUI() {
  const c = active();
  // Typing during a turn turns the stop button back into a send button, which
  // redirects the turn rather than ending it.
  const on = Boolean(c?.streaming) && !el.input.value.trim();
  el.sendBtn.classList.toggle('stop', on);
  el.sendIcon.innerHTML = on
    ? '<rect x="6" y="6" width="12" height="12" rx="2.5"/>'
    : `<path d="${SEND_PATH}"/>`;
  el.sendBtn.setAttribute('aria-label', on ? 'Stop' : c?.streaming ? 'Redirect' : 'Send');
  updateSendEnabled();
  updateHeaderMeta();
  updateRunBar();
  updateSessionPanel();
  // A turn ending changes its log line from "Working" to "Worked …".
  if (c?.messages.length) regroupTurn(c, c.messages.length - 1);
  applyStatus();
}

/**
 * Model / effort / context under the chat title. Context comes from the last
 * result event: prompt tokens plus both cache figures, against the model's own
 * reported window.
 */
const CONTEXT_WARN = 60;
const CONTEXT_HOT = 80;

/** Percentage of the window in use for the active chat, or null. */
function contextPct() {
  const u = active()?.context;
  return u?.window ? Math.round((u.used / u.window) * 100) : null;
}

function updateHeaderMeta() {
  const u = active()?.context;
  const pct = contextPct();
  // Absolute figures as well as the percentage: a bare percentage once hid the
  // fact that it was computed against the wrong model's window.
  // Short in the crumb; the absolute figures live in the inspector's Context
  // pane, a tap away. (A bare percentage once hid that it was computed against
  // the wrong model's window, which is why the pane keeps both.)
  el.headerMeta.textContent = u?.window ? `${pct}% context` : '';
  el.headerMeta.title = u?.window ? `${tokens(u.used)} of ${tokens(u.window)} tokens` : '';
  el.headerMeta.classList.toggle('warn', pct !== null && pct >= CONTEXT_WARN && pct < CONTEXT_HOT);
  el.headerMeta.classList.toggle('hot', pct !== null && pct >= CONTEXT_HOT);
  if (!$('ctxPop').hidden) { if (u?.window) renderContextPane(); else setCtxPop(false); }
  updateContextBanner();
}

/*
 * The banner appears by itself only once context is worth acting on — a warning
 * shown from 10% is one you learn to ignore before it matters. But it can be
 * summoned at any level by tapping the context figure, because it also carries
 * "Save to workspace", which is useful long before the chat is nearly full.
 *
 * `c.ctxOpen` is tri-state: undefined leaves it to the threshold, true forces
 * it open, false keeps it shut. Dismissal re-arms if the figure climbs another
 * 5 points — gone forever would hide a worsening problem.
 */
function updateContextBanner() {
  const pct = contextPct();
  const c = active();
  const bar = $('ctxBanner');
  if (!bar) return;

  const hasContext = pct !== null && Boolean(c?.sessionId);
  const overThreshold = hasContext && pct >= CONTEXT_HOT;
  const reArmed = c?.ctxDismissedAt !== undefined && pct >= c.ctxDismissedAt + 5;
  if (reArmed) delete c.ctxOpen;

  const show = hasContext && (c.ctxOpen === true
    || (overThreshold && c.ctxOpen !== false));

  bar.classList.toggle('up', !show);
  bar.hidden = !show && !bar.dataset.everShown;
  if (show) {
    bar.dataset.everShown = '1';   // keep it in the layout so it can slide away
    $('ctxPct').textContent = `${pct}%`;
  }
  // Always signal that the figure does something once there is one to tap.
  el.headerMeta.classList.toggle('tappable', hasContext);
}

$('ctxClose').addEventListener('click', () => {
  const c = active();
  if (c) { c.ctxOpen = false; c.ctxDismissedAt = contextPct() ?? 0; }
  updateContextBanner();
});

// Tapping the context figure opens a small popover (v80; was the inspector's
// Context pane) with the figures, "Continue in a new chat", "Save handover to
// workspace" and "Branch this chat" at any percentage. The banner still appears by
// itself past 80%.
function setCtxPop(open) {
  const pop = $('ctxPop');
  if (open) renderContextPane();
  pop.hidden = !open;
  if (open) {
    // Anchored under the figure, kept inside the header.
    const hb = el.headerMeta.closest('.header').getBoundingClientRect();
    const mb = el.headerMeta.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(mb.left - hb.left - 12, hb.width - pop.offsetWidth - 8))}px`;
  }
  el.headerMeta.setAttribute('aria-expanded', String(open));
}
el.headerMeta.addEventListener('click', (e) => {
  if (!active() || contextPct() === null) return;
  e.stopPropagation();
  setCtxPop($('ctxPop').hidden);
});
$('ctxPop').addEventListener('click', (e) => {
  // Branch keeps it open to show "Branching…"; the others hand off to a sheet.
  if (e.target.closest('#icContinue')) setCtxPop(false);
});
document.addEventListener('click', (e) => {
  if (!$('ctxPop').hidden && !e.target.closest('#ctxPop')) setCtxPop(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('ctxPop').hidden) setCtxPop(false);
});

function tokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function updateSessionPanel() {
  const id = active()?.sessionId;
  el.sessionIdText.textContent = id ?? 'not started';
  el.sessionIdText.classList.toggle('muted', !id);
  el.copyResume.disabled = !id;
  el.copyId.disabled = !id;
}

/* Same fallback path as the code-copy button — Safari refuses the async
   clipboard API whenever it judges the user gesture to have lapsed. */
function copyText(button, text, label) {
  copyToClipboard(text)
    .then((ok) => { button.textContent = ok ? 'Copied' : 'Failed'; })
    .catch(() => { button.textContent = 'Failed'; })
    .finally(() => setTimeout(() => { button.textContent = label; }, 1400));
}

/**
 * Usage information is reference material, not an alert: on a subscription
 * "extra usage unavailable" is a permanent, actionless fact. Only a genuine
 * block reaches the banner; the rest lives in Settings.
 */
const WINDOW_LABEL = { five_hour: '5-hour', seven_day: 'weekly' };

/**
 * When a plan window resets, phrased for a glance.
 *
 * A 5-hour window resets today, so a time is enough; a weekly one may be days
 * out, where a bare time would be actively misleading.
 */
function resetLabel(epochSeconds) {
  if (!epochSeconds) return '';
  const when = new Date(epochSeconds * 1000);
  if (Number.isNaN(when.getTime())) return '';
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameDay = when.toDateString() === new Date().toDateString();
  return sameDay ? time : `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** The window closest to its limit — the one that will actually bite first. */
function tightestWindow(info) {
  const windows = info?.unifiedWindows;
  if (!windows) return null;
  return Object.entries(windows)
    .filter(([, w]) => typeof w?.utilization === 'number')
    .map(([key, w]) => ({
      key,
      label: WINDOW_LABEL[key] ?? key.replace(/_/g, ' '),
      pct: Math.round(w.utilization * 100),
      resetsAt: w.resetsAt,
    }))
    .sort((a, b) => b.pct - a.pct)[0] ?? null;
}

/*
 * Subscription plan usage, which `unifiedWindows` reports on every turn: how
 * much of the 5-hour and weekly allowance is gone, and when each resets.
 *
 * The banner stays quiet below 85% — a warning shown constantly is not a
 * warning. The full picture lives in Settings, where it can be looked up rather
 * than pushed.
 */
function recordRateLimit(info) {
  if (!info) return;
  state.rateLimit = info;
  updateUsagePanel();

  const blocked = info.status && info.status !== 'allowed';
  const tightest = tightestWindow(info);

  if (blocked) {
    const which = WINDOW_LABEL[info.rateLimitType] ?? 'plan';
    const resets = resetLabel(info.resetsAt) || resetLabel(tightest?.resetsAt);
    const overage = info.overageStatus === 'rejected'
      ? ' Extra usage is unavailable.'
      : '';
    showError(
      `${which} limit reached.${resets ? ` Resets ${resets}.` : ''}${overage}`,
      'err',
    );
    return;
  }

  if (tightest && tightest.pct >= 85) {
    const resets = resetLabel(tightest.resetsAt);
    showError(
      `${tightest.label} usage ${tightest.pct}%${resets ? ` · resets ${resets}` : ''}`,
      'warn',
    );
  }
}

/* ---------------- run lifecycle ---------------- */

/*
 * Handlers shared by the foreground and background streams. A background
 * agent can raise a permission prompt too, and its run is the only place that
 * prompt can arrive while no foreground turn is open.
 */
function onPermission(c, raw) {
  try {
    const p = JSON.parse(raw);
    // A reattached stream replays from its start; one card per request.
    if (c.messages.some((m) => m.role === 'permission' && m.requestId === p.requestId)) return;
    appendMessage(c, {
      role: 'permission',
      text: '',
      tools: [],
      requestId: p.requestId,
      toolName: p.toolName,
      input: p.input,
      question: p.question ?? null,
      // Every question in the call; older servers sent only `question`.
      questions: Array.isArray(p.questions) ? p.questions : null,
      picks: [],
      plan: typeof p.plan === 'string' ? p.plan : null,
      decision: null,
      answer: '',
    });
    // Arriving and being answered are both status transitions; without these
    // the header, alert and chat list would not move until some other event
    // repainted.
    applyStatus();
    refreshSessionsIfOpen();
  } catch { /* ignore */ }
}

function onPermissionDecided(c, raw) {
  try {
    const { requestId, decision, answer } = JSON.parse(raw);
    const i = c.messages.findIndex((m) => m.role === 'permission' && m.requestId === requestId);
    if (i >= 0) {
      c.messages[i].decision = decision;
      if (answer) c.messages[i].answer = answer;
      paintAt(c, i);
      applyStatus();
      refreshSessionsIfOpen();
    }
  } catch { /* ignore */ }
}

/** The live background-agent set. REPLACE semantics, as the SDK sends it. */
function onBackground(c, raw) {
  try {
    const { tasks } = JSON.parse(raw);
    c.bgTasks = Array.isArray(tasks) ? tasks : [];
    // A card read from disk defaults to finished; the live set knows better.
    for (const t of c.bgTasks) {
      if (t.toolUseId) touchAgent(c, t.toolUseId, (card) => { card.status = 'running'; });
    }
    applyStatus();
    refreshSessionsIfOpen();
  } catch { /* ignore */ }
}

/**
 * Agent cards are indexed while streaming, so a chat loaded from disk had an
 * empty index and every live update to its cards was silently dropped.
 */
function rebuildAgentIdx(c) {
  c.agentIdx = new Map();
  c.messages.forEach((m, msgIndex) => {
    for (const card of m.agents ?? []) {
      if (card?.id) c.agentIdx.set(card.id, { msgIndex, card });
    }
  });
}

/**
 * Follow a background run: a background agent's traffic, then — if Claude
 * follows up on its own — that follow-up, once the run is `promoted`.
 *
 * A second slot beside the foreground stream, because your own turn and the
 * agent's run can be live at once. Claude's follow-up gets its own current
 * bubble for the same reason: a message sent in that window must not have
 * the follow-up written into its reply.
 */
function attachBg(c, runId, since = 0) {
  c.bg?.es?.close();
  const url = `/api/chat/stream?id=${encodeURIComponent(runId)}${since ? `&since=${since}` : ''}`;
  const es = new EventSource(url);
  const slot = { es, runId, lastSeq: since, promoted: c.bg?.runId === runId && c.bg.promoted,
    current: null, currentIndex: -1 };
  c.bg = slot;
  const seq = (e) => { slot.lastSeq = Number(e.lastEventId) || slot.lastSeq; };

  es.addEventListener('claude', (e) => {
    seq(e);
    let o;
    try { o = JSON.parse(e.data); } catch { return; }
    // Run handleClaude against this slot's bubble, not the foreground one.
    const saved = [c.current, c.currentIndex];
    c.current = slot.current;
    c.currentIndex = slot.currentIndex;
    try { handleClaude(c, o); } finally {
      slot.current = c.current;
      slot.currentIndex = c.currentIndex;
      [c.current, c.currentIndex] = saved;
    }
  });
  es.addEventListener('background', (e) => { seq(e); onBackground(c, e.data); });
  es.addEventListener('permission', (e) => { seq(e); onPermission(c, e.data); scheduleInbox(); });
  es.addEventListener('permission_decided', (e) => { seq(e); onPermissionDecided(c, e.data); scheduleInbox(); });
  es.addEventListener('promoted', (e) => {
    seq(e);
    slot.promoted = true;
    applyStatus();
    refreshSessionsIfOpen();
  });

  const close = () => {
    es.close();
    if (c.bg === slot) c.bg = null;
    if (slot.current) {
      slot.current.streaming = false;
      slot.current.thinking = false;
      paintAt(c, slot.currentIndex);
    }
  };
  es.addEventListener('done', (e) => {
    seq(e);
    let payload = {};
    try { payload = JSON.parse(e.data); } catch { /* ignore */ }
    const replied = slot.promoted;
    close();
    // A follow-up is a reply like any other: mark it if you were elsewhere.
    if (replied && c !== active()) c.unread = true;
    else if (replied) markSeen(c);
    if (payload.backgroundRunId) attachBg(c, payload.backgroundRunId);
    if (c === active()) setStreamingUI(); else applyStatus();
    refreshSessions();
    updateUnreadBadge();
  });
  es.addEventListener('fatal', () => { close(); applyStatus(); refreshSessionsIfOpen(); });
  es.onerror = () => {
    // CLOSED means the run has gone (usually expired after finishing). What
    // it carried is on disk; read it rather than show a stale state.
    if (es.readyState !== EventSource.CLOSED) return;   // EventSource retries itself
    const wasPromoted = slot.promoted;
    close();
    c.bgTasks = [];
    applyStatus();
    refreshSessionsIfOpen();
    if (wasPromoted || c === active()) resyncConversation(c, { quiet: true });
  };
  applyStatus();
  refreshSessionsIfOpen();
}

function attach(c, runId, since = 0) {
  c.es?.close();
  const url = `/api/chat/stream?id=${encodeURIComponent(runId)}${since ? `&since=${since}` : ''}`;
  const es = new EventSource(url);
  c.es = es;
  c.runId = runId;
  c.streaming = true;
  if (c === active()) setStreamingUI();
  refreshSessions();

  es.addEventListener('claude', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    if (c.reconnecting) { c.reconnecting = false; if (c === active()) showError(''); }
    try { handleClaude(c, JSON.parse(e.data)); } catch { /* ignore malformed */ }
  });

  /*
   * Claude wants to run something the classifier would not approve on its own.
   * Rendered as a card in the transcript rather than a modal: the prompt is a
   * buffered event, so it replays after a reconnect, and a modal that reappeared
   * on every reconnect would be worse than one that scrolls with the answer.
   */
  es.addEventListener('permission', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    onPermission(c, e.data);
    scheduleInbox();
  });

  es.addEventListener('permission_decided', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    onPermissionDecided(c, e.data);
    scheduleInbox();
  });

  // Background agents: the set can change during a turn, not just after it.
  es.addEventListener('background', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    onBackground(c, e.data);
  });

  // A message was injected into this turn. Show it so the redirect is visible
  // in the transcript rather than appearing to come from nowhere.
  es.addEventListener('steer', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    try {
      const { message } = JSON.parse(e.data);
      if (message) appendMessage(c, { role: 'user', text: message, steer: true });
    } catch { /* ignore */ }
  });

  es.addEventListener('session', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    try {
      const { sessionId } = JSON.parse(e.data);
      if (sessionId) {
        rekey(c, sessionId);
        if (c.chosenPending) {
          const chosen = c.chosenPending;
          delete c.chosenPending;
          api(`/api/sessions/${encodeURIComponent(sessionId)}/meta`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chosen }),
          }).catch(() => {});
        }
        if (c === active()) setStreamingUI();
        refreshSessions();
      }
    } catch { /* ignore */ }
  });

  es.addEventListener('done', (e) => {
    c.lastSeq = Number(e.lastEventId) || c.lastSeq;
    let payload = {};
    try { payload = JSON.parse(e.data); } catch { /* ignore */ }
    es.close();
    c.es = null;
    c.runId = null;
    c.streaming = false;
    c.reconnecting = false;
    clearTimeout(c.reconnectTimer);
    c.current = null;
    c.currentIndex = -1;
    if (c === active()) { setStreamingUI(); markSeen(c); }
    else c.unread = true;          // finished while you were elsewhere
    if (payload.exitCode && payload.exitCode !== 0 && c === active()) {
      showError(payload.stderr?.trim()?.split('\n').pop() || `Claude exited with code ${payload.exitCode}`);
    }
    // An agent is still running: follow the run that carries it.
    if (payload.backgroundRunId && c.bg?.runId !== payload.backgroundRunId) {
      attachBg(c, payload.backgroundRunId);
    }
    refreshSessions();
    updateUnreadBadge();
  });

  es.addEventListener('fatal', (e) => {
    let message = 'Run failed';
    try { message = JSON.parse(e.data).message; } catch { /* ignore */ }
    es.close();
    c.es = null;
    c.streaming = false;
    // The spinner lives on the assistant placeholder, not on c.streaming, so
    // clearing the run alone left "Thinking…" running under the error banner.
    if (c.current) {
      c.current.thinking = false;
      c.current.streaming = false;
      paintAt(c, c.currentIndex);
    }
    c.current = null;
    c.currentIndex = -1;
    if (c === active()) { showError(message); setStreamingUI(); }
    else c.unread = true;
    refreshSessions();
    updateUnreadBadge();
  });

  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      const wasStreaming = c.streaming;
      c.es = null;
      c.streaming = false;
      clearTimeout(c.reconnectTimer);
      if (c === active()) setStreamingUI();
      refreshSessions();
      /*
       * The stream died before `done`. Usually the run was discarded after it
       * finished, so the server answers 404 — fatal for EventSource, no retry.
       * The reply is on disk; read it rather than leaving the chat frozen on
       * the user's own message.
       */
      if (wasStreaming) resyncConversation(c, { quiet: true });
    } else {
      c.reconnecting = true;
      if (c === active()) showError('Reconnecting…', 'warn');
      /*
       * A reconnect that never completes leaves the chat silently stale.
       * Give it a window, then fall back to reading from disk.
       */
      clearTimeout(c.reconnectTimer);
      c.reconnectTimer = setTimeout(() => {
        if (c.reconnecting) {
          c.es?.close();
          c.es = null;
          c.streaming = false;
          c.reconnecting = false;
          if (c === active()) { setStreamingUI(); showError(''); }
          resyncConversation(c, { quiet: true });
        }
      }, RECONNECT_GIVE_UP_MS);
    }
  };
}

/*
 * How long to let EventSource keep retrying before reading from disk instead.
 * Long enough for a real network blip, short enough that a chat is never stale
 * for minutes without the user noticing.
 */
const RECONNECT_GIVE_UP_MS = 15000;

async function send(text) {
  const c = active();
  if (!c || c.sending) return;
  // v101: one send at a time per chat. The Steps read below can wait on the
  // network; before this, each tap during that wait started another send, and
  // all of them reached the server once it came back (8 copies, 2026-10-07).
  c.sending = true;
  try { await sendNow(c, text); } finally { c.sending = false; }
}

async function sendNow(c, text) {
  showError('');

  const attached = c.attachments.filter((a) => a.status === 'ok' && a.path);
  let shown = attached.length
    ? `${text}${text ? '\n\n' : ''}📎 ${attached.map((a) => a.name).join(', ')}`
    : text;
  let sent = attached.length
    ? `${text}\n\nAttached files (read these from the workspace):\n${attached.map((a) => `- ${a.path}`).join('\n')}`
    : text;
  // Steering: the open tasks go as plain text, so what Claude receives is
  // exactly what the bubble shows, wherever the task file lives.
  const todoBlock = c.attachTodos ? todoAttachBlock(todoItemsOf(c)) : '';
  if (todoBlock) {
    const n = todoItemsOf(c).filter((t) => !t.done).length;
    shown = `${shown}${shown ? '\n\n' : ''}📋 ${n} task${n === 1 ? '' : 's'} attached`;
    sent = `${sent}${sent ? '\n\n' : ''}${todoBlock}`;
  }
  c.attachTodos = false;
  // A project chat's first message names the project and its brief; Claude
  // reads the brief with its own tools rather than us pasting it in. Last,
  // like attached files: first would make it the chat's derived title.
  if (!c.sessionId && c.projectHeader) {
    shown = `${shown}${shown ? '\n\n' : ''}Project brief: ${projectName(c.projectId)}`;
    sent = `${sent}${sent ? '\n\n' : ''}${c.projectHeader}`;
  }
  c.projectHeader = null;

  // v101: the message leaves the box and shows in the chat before anything
  // waits on the network, so a slow or dead connection can't leave it there to
  // be sent again, or wipe what's typed next when the wait ends.
  // v104: kept so a Stop before the reply starts can give the text back (the
  // CLI drops a prompt interrupted that early: it never reaches the transcript).
  c.lastSent = { text, at: Date.now() };
  appendMessage(c, { role: 'user', text: shown });
  // Per-run accumulators, cleared here rather than in finishRun because a turn
  // can produce several result records (see finishRun).
  c.runDenials = [];
  c.runDurationMs = 0;
  // Placeholder immediately, so the UI shows it is Claude's turn now rather
  // than 1-3s later when the first stream event lands. startAssistant() reuses
  // this on message_start instead of appending a second bubble.
  startAssistant(c);
  c.draft = '';
  c.attachments = [];
  el.input.value = '';
  saveDrafts();
  paintAttachments();
  autoGrow();
  updateSendEnabled();

  // v76: what changed in Steps since Claude last heard — sent, not shown.
  // v101: capped, so a hung read delays the send by seconds, not a timeout.
  if (c.sessionId && needsTodos(c)) {
    await Promise.race([loadTodos(c), new Promise((r) => setTimeout(r, 2500))]).catch(() => {});
  }
  const stepsLine = stepsStatusLine(c);
  if (stepsLine) sent = `${sent}${sent ? '\n\n' : ''}${stepsLine}`;

  if (!c.sessionId) {
    c.model = c.model ?? (state.model || null);
    c.effort = c.effort ?? (state.effort || null);
    c.permissionMode = c.permissionMode ?? (state.permissionMode || null);
  }
  // A fresh turn blurs again. Steering does not pass through here, so a
  // comment added while watching keeps the chat visible.
  c.peek = false;
  c.streaming = true;
  setStreamingUI();

  try {
    const run = await api('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: sent,
        sessionId: c.sessionId,      // this conversation's session, never a global one
        model: c.model || state.model || undefined,
        effort: c.effort || state.effort || undefined,
        permissionMode: c.permissionMode || state.permissionMode,
        // Only meaningful on the first message; the session keeps its agent.
        agent: c.sessionId ? undefined : (state.runAgent || undefined),
      }),
    });
    c.lastSeq = 0;
    attach(c, run.runId);
    markDecisionsHeard(c);
  } catch (err) {
    c.streaming = false;
    if (c === active()) {
      showError(err.message);
      // v101: not sent, so give the text back to resend — unless something
      // new has been typed meanwhile.
      if (text && !el.input.value.trim()) {
        el.input.value = text;
        c.draft = text;
        saveDrafts();
        autoGrow();
      }
      setStreamingUI();
    }
  }
}
const STOP_GRACE_MS = 1500;   // v104: a Stop this soon after sending is a double press


async function stop() {
  const c = active();
  // v104: nothing back from Claude yet means the CLI will drop the prompt, so
  // keep the text to put back once the stop goes through.
  const early = !c.current || (!c.current.text && !c.current.tools.length);
  const lost = early ? c.lastSent?.text : '';
  if (!c?.runId) return;
  try {
    await api('/api/chat/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: c.runId }),
    });
  } catch (err) {
    return;
  }
  if (lost && !el.input.value.trim() && active() === c) {
    el.input.value = lost;
    c.draft = lost;
    saveDrafts();
    autoGrow();
    updateSendEnabled();
    showError('Stopped before Claude replied. Your message is back in the box.', 'warn');
    showError(err.message);
  }
}

/* ---------------- conversation switching ---------------- */

function switchTo(key) {
  const from = active();
  if (from) from.draft = el.input.value;   // the draft belongs to the chat you're leaving
  saveDrafts();
  if (from && from.key !== key) stashView(from);

  // v75: decide where it opens before it counts as seen (settleScroll).
  const next = convs.get(key);
  if (next && from !== next) {
    const s = next.sessionId ? sessionCache.find((x) => x.id === next.sessionId) : null;
    const asking = next.messages.some((m) => m.role === 'permission' && !m.decision);
    const unread = Boolean(next.unread || (s && isUnread(s, next)));
    next.landing = asking ? 'prompt' : unread ? 'reply' : null;
    next.landingUntil = Date.now() + 8000;   // long enough for the server copy to replace the device copy
  }

  activeKey = key;
  closeHub();   // v77: opening a chat leaves the hub
  const c = active();
  if (!c) return;
  c.unread = false;
  markSeen(c);
  addTab(key, 'open');
  paintOpenSwitch();   // v79: the highlight moves now, not after the next network round trip
  markActiveRow();

  el.input.value = c.draft ?? '';
  el.title.textContent = c.title;
  renderActive();
  setStreamingUI();
  paintAttachments();
  autoGrow();
  showError('');
  // v72: which chat is on screen is per device, so only the local copy; and no
  // whole-list refetch per switch — just move the highlight.
  writeLocalPrefs();
  markActiveRow();
  updateUnreadBadge();
  updateTodoBadge();
  paintPlanStrip(c);
  if (needsTodos(c) && c.sessionId) loadTodos(c).catch(() => {});
  if (todoSheetOpen()) openTodoSheet(inspector.pane);
}

/** Server message shape -> the client's message shape. */
/** v76: the hidden "[Steps: …]" line a sent message carries (stepsStatusLine). */
const STEPS_LINE_RE = /\n*\[Steps: [^\n]*\]\s*$/;

function hydrateMessages(session) {
  return session.messages.map((m) => ({
    role: m.role,
    text: m.role === 'user' && typeof m.text === 'string' ? m.text.replace(STEPS_LINE_RE, '') : m.text,
    kind: m.kind,
    name: m.name,
    tools: m.tools ?? [],
    agents: m.agents ?? [],
    thinkText: m.thinking ?? '',
    thinking: false,
    streaming: false,
    timestamp: m.timestamp ?? null,
  }));
}

/**
 * Re-read a conversation from disk and redraw it.
 *
 * The transcript is always the truth. A stream can end without ever delivering
 * the answer — a run is discarded `RUN_TTL_MS` after it finishes, so a phone
 * that was asleep when the turn completed reconnects to a 404, which
 * EventSource treats as fatal and never retries. The reply exists on disk but
 * nothing was redrawing it, so the chat sat on the user's own last message
 * until the whole app was reloaded.
 */
async function resyncConversation(c, { quiet = false } = {}) {
  if (!c?.sessionId || c.resyncing) return;
  c.resyncing = true;
  if (!quiet && c === active()) showLoading(true, 'Refreshing…');
  try {
    const session = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}`);
    c.knownModified = session.lastModified ?? null;
    c.messages = hydrateMessages(session);
    rebuildAgentIdx(c);
    // The background slot's bubble pointed into the old message list.
    if (c.bg) { c.bg.current = null; c.bg.currentIndex = -1; }
    c.renderFrom = undefined;        // back to the tail after a resync
    applySessionSettings(c, session.settings);
    c.context = session.context ?? null;
    c.current = null;
    c.currentIndex = -1;
    if (c === active()) {
      renderActive();
      updateHeaderMeta();
      updateRunBar();
      if (!quiet) showError('');
    }
  } catch (err) {
    if (!quiet && c === active()) showError(`Could not refresh: ${err.message}`);
  }
  c.resyncing = false;
}

/** A chat is being fetched. Shown in the transcript, where the wait happens. */
function showLoading(on, label = 'Loading chat…') {
  if (!on) { el.transcript.querySelector('.loading')?.remove(); return; }
  el.transcript.innerHTML = `<div class="loading"><i class="dot"></i>${escapeHtml(label)}</div>`;
}

async function openSession(id) {
  closeDrawer();

  // Already open — switch to it. Never refetch: that would discard an
  // in-progress response and the draft.
  // v99: a chat already in memory is checked against the server too. It was
  // switched to as it stood, so a chat continued on another device showed its
  // old messages here until the app was reloaded (reported as "stale content").
  if (convs.has(id)) { switchTo(id); freshen(convs.get(id), { force: true }); return; }

  // v72: the device copy paints at once; the server's copy replaces it if the
  // chat has moved on since.
  const cached = await store.getTranscript(id);
  if (cached && !convs.has(id)) {
    const c = convFromSession(id, cached);
    convs.set(id, c);
    switchTo(id);
    revalidateSession(c, cached.lastModified);
    return;
  }
  if (convs.has(id)) { switchTo(id); return; }

  // Swap the transcript for a spinner *before* awaiting, so the tap registers
  // immediately instead of leaving the previous chat on screen. The chat being
  // left is put aside first, or it would keep the spinner instead of itself.
  stashView(active());
  el.title.textContent = 'Loading…';
  showLoading(true);

  try {
    const session = await api(`/api/sessions/${encodeURIComponent(id)}`);
    store.putTranscript(id, session);
    if (convs.has(id)) { switchTo(id); return; }
    convs.set(id, convFromSession(id, session));
    switchTo(id);
  } catch (err) {
    showLoading(false);
    renderActive();
    showError(err.message);
  }
}

/**
 * v9: remove what a run has already written to the transcript, so a replay
 * from the start of its stream does not add it a second time. A run's own
 * messages are the assistant ones stamped at or after it started; user messages
 * stay (the replay never recreates them, and a steer adds one mid-run).
 */
function dropRunMessages(c, startedAt) {
  if (!startedAt) return;
  const from = startedAt - 2000;   // same server clock; slack for rounding
  const keep = c.messages.filter((m) => !(m.role === 'assistant' && m.timestamp && Date.parse(m.timestamp) >= from));
  if (keep.length === c.messages.length) return;
  c.messages = keep;
  c.fromCache = keep;
  c.fromCacheLen = keep.length;
  rebuildAgentIdx(c);
  c.current = null;
  c.currentIndex = -1;
  c.renderFrom = undefined;
  c.view = null;
}

/** A conversation built from a server transcript (fresh or the device copy). */
function convFromSession(id, session) {
  const c = makeConv({ key: id, sessionId: id, title: session.title });
  c.messages = hydrateMessages(session);
  c.knownModified = session.lastModified ?? null;   // v99: freshen() compares against it
  // revalidateSession: untouched since it was built (same list, same length).
  c.fromCache = c.messages;
  c.fromCacheLen = c.messages.length;
  rebuildAgentIdx(c);
  // The chat's real settings, derived from its transcript. Without this the
  // chips kept showing this device's preferences.
  applySessionSettings(c, session.settings);
  c.context = session.context ?? null;
  applyProjectFields(c, session);
  c.draft = loadDrafts()[id] ?? '';
  return c;
}

/**
 * Check a chat opened from the device copy against the server. Replaced only
 * if it changed and nothing has happened in it here since — a turn started
 * from the stale copy resyncs itself when it ends.
 */
async function revalidateSession(c, cachedAt) {
  let session;
  try {
    session = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}`);
  } catch {
    return;   // offline: the device copy stands
  }
  store.putTranscript(c.sessionId, session);
  if (session.lastModified === cachedAt) return;
  // v99: touched here since it was drawn — the server copy still wins once
  // nothing is in flight, through freshen(), rather than being dropped.
  if (c.streaming || c.runId || c.messages !== c.fromCache || c.messages.length !== c.fromCacheLen) {
    if (!c.streaming) freshen(c, { force: true });
    return;
  }
  c.knownModified = session.lastModified ?? null;
  c.title = session.title;
  c.messages = hydrateMessages(session);
  rebuildAgentIdx(c);
  applySessionSettings(c, session.settings);
  c.context = session.context ?? null;
  applyProjectFields(c, session);
  c.renderFrom = undefined;
  c.view = null;
  if (c === active()) {
    el.title.textContent = c.title;
    renderActive();
    updateHeaderMeta();
    updateRunBar();
  }
}

/*
 * v99: bring a chat in memory up to the server's copy, cheaply. Forced on a
 * switch, back from the background and when a turn finished elsewhere; else
 * skipped when the chat list says nothing changed since this device read it
 * (the list can be older than the chat, so it is never trusted on a switch).
 * The transcript is fetched with an ETag, so an unchanged chat costs a 304.
 * Messages are replaced only when they differ — a redraw would lose your
 * place in a chat you were reading.
 */
async function freshen(c, { force = false } = {}) {
  if (!c?.sessionId || c.streaming || c.reconnecting || c.resyncing || c.freshening) return;
  // A question or approval card lives only on this device until answered.
  if (c.messages.some((m) => m.role === 'permission' && !m.decision)) return;
  const listed = sessionCache.find((s) => s.id === c.sessionId)?.lastModified ?? null;
  if (!force && c.knownModified && (!listed || listed <= c.knownModified)) return;
  c.freshening = true;
  try {
    const session = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}`);
    store.putTranscript(c.sessionId, session);
    if (c.streaming || c.reconnecting || c.resyncing) return;   // a turn started meanwhile; its end resyncs
    c.knownModified = session.lastModified ?? null;
    const next = hydrateMessages(session);
    // Answered cards are device-only too: compared without them, so a chat
    // that hasn't moved on is never redrawn (that would lose your place).
    const sig = (all) => {
      const ms = all.filter((m) => m.role !== 'permission');
      return `${ms.length}|${ms.at(-1)?.role ?? ''}|${(ms.at(-1)?.text ?? '').length}`;
    };
    if (sig(next) === sig(c.messages) && session.title === c.title) return;
    c.title = session.title ?? c.title;
    c.messages = next;
    c.fromCache = next;
    c.fromCacheLen = next.length;
    rebuildAgentIdx(c);
    if (c.bg) { c.bg.current = null; c.bg.currentIndex = -1; }
    applySessionSettings(c, session.settings);
    c.context = session.context ?? null;
    applyProjectFields(c, session);
    c.current = null;
    c.currentIndex = -1;
    c.renderFrom = undefined;
    c.view = null;
    if (c === active()) {
      el.title.textContent = c.title;
      renderActive();
      updateHeaderMeta();
      updateRunBar();
    }
    renderTabs();
  } catch {
    // Offline or gone: what is on screen stands.
  } finally {
    c.freshening = false;
  }
}

function newSession() {
  closeDrawer();
  const key = `new-${++newCounter}`;
  convs.set(key, makeConv({ key }));
  switchTo(key);
}

/* ---------------- attachments ---------------- */

function formatBytes(n) {
  if (n === null || n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function paintAttachments() {
  const c = active();
  const list = c?.attachments ?? [];
  const todo = hasTodoAttachment(c)
    ? `<div class="chip ok todo-chip"><span>📋 Open tasks</span><i>${todoItemsOf(c).filter((t) => !t.done).length}</i>
        <button type="button" data-todo-detach="1" aria-label="Don't attach tasks">×</button></div>`
    : '';
  const brief = c?.projectHeader
    ? `<div class="chip ok proj-chip">${FOLDER_ICON}<span>${escapeHtml(projectName(c.projectId))} brief</span>
        <button type="button" data-brief-detach="1" aria-label="Don't send the project brief line">×</button></div>`
    : '';
  el.attachments.hidden = !list.length && !todo && !brief;
  el.attachments.innerHTML = brief + todo + list
    .map((a, i) => `<div class="chip ${a.status}">
      <span>${escapeHtml(a.name)}</span>
      <i>${a.status === 'pending' ? 'uploading…' : a.status === 'failed' ? 'failed' : formatBytes(a.size)}</i>
      <button type="button" data-idx="${i}" aria-label="Remove">×</button>
    </div>`)
    .join('');
}

async function attachFiles(files) {
  const c = active();
  if (!c) return;
  for (const file of files) {
    const entry = { name: file.name, status: 'pending', size: file.size, path: null };
    c.attachments.push(entry);
    if (c === active()) paintAttachments();
    try {
      const saved = await api('/api/upload', {
        method: 'POST',
        headers: { 'X-Filename': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      entry.status = 'ok';
      entry.path = saved.path;
      entry.name = saved.name;
      entry.size = saved.size;
    } catch (err) {
      entry.status = 'failed';
      showError(`${file.name}: ${err.message}`);
    }
    if (c === active()) paintAttachments();
  }
  updateSendEnabled();
}

/* ---------------- chat folder ---------------- */

/*
 * The folder the chat on screen is working in. Every chat runs from the workspace
 * root, so this is inferred from what its tool calls touch (public/folder.js),
 * falling back to the workspace itself. A workspace folder opens in the file browser;
 * one outside it (~/projects/…) can't, since the browser is workspace-only.
 */
let matchers = null;
let matchersFor = null;

/** Matchers for this workspace and the current Projects folders (public/folder.js). */
function folderMatchersNow() {
  const dir = state.status?.workspaceDir;
  const areas = projectsOn() ? [projectsCfg.dir, projectsCfg.archiveDir] : [];
  const skip = state.status?.uploadDir ? [state.status.uploadDir] : [];
  const key = JSON.stringify([dir, areas, skip]);
  if (matchersFor !== key) { matchers = folderMatchers(dir, { areas, skip }); matchersFor = key; }
  return matchers;
}
/** Drag handle (v73): the project chain and the Open chats list. */
const GRIP_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';

const CHAIN_ICON = '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/></svg>';
const ONEOFF_ICON = '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 0 1-11.6 7.1L4 20l1-4.2A8 8 0 1 1 20 12z"/><path d="M12 9v6M9 12h6"/></svg>';
const FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

/**
 * v80: a chat's project tag — short name in blue, place in the chain in grey —
 * drawn the same in the header, sidebar rows, open-chat tiles and the Inbox.
 * (Before, some had a folder icon and some didn't, and the header was grey.)
 */
function projTagHtml(projId, where) {
  return `<span class="ptag"><span class="s-proj">${escapeHtml(shortName(projectName(projId)))}</span>${
    where ? `<span class="ptag-part"> · ${escapeHtml(where)}</span>` : ''}</span>`;
}

function paintFolder(c = active()) {
  const btn = el.chatFolder;
  const workspaceDir = state.status?.workspaceDir;
  if (!c || !workspaceDir) { btn.hidden = true; return; }
  if (c.projectId) {
    // v70: a project chat shows its project and place in the chain instead,
    // and the crumb opens the project page.
    const where = c.side ? 'One-off chat' : c.part ? `Part ${c.part}` : 'New part';
    btn.dataset.dir = '';
    btn.dataset.project = c.projectId;
    btn.disabled = false;
    btn.innerHTML = projTagHtml(c.projectId, where);
    btn.setAttribute('aria-label', `Project ${projectName(c.projectId)}, ${where}. Open the project`);
    btn.hidden = false;
    if (!proj.data) loadProjects().then(() => paintFolder()).catch(() => {});
    return;
  }
  delete btn.dataset.project;
  folderMatchersNow();
  const wsName = workspaceDir.split('/').filter(Boolean).pop();
  // Re-inferred only when the chat has grown: every switch re-read every
  // tool call (v72 profile: 16 ms at 4x throttle on a long chat).
  const sig = `${matchersFor}:${c.messages.length}:${c.messages.at(-1)?.tools?.length ?? 0}`;
  if (c.folderSig !== sig) { c.folder = inferFolder(c.messages, matchers); c.folderSig = sig; }
  const folder = c.folder;
  const outside = folder?.startsWith('~/');
  btn.dataset.dir = folder && !outside ? folder : '';
  btn.disabled = Boolean(outside);
  // v80: plain grey text, no icon — as the sidebar shows a chat's folder.
  btn.innerHTML = `<span class="cf-path">${escapeHtml(folder ?? wsName)}</span>`;
  btn.setAttribute('aria-label', `Working in ${folder ?? wsName}${outside ? '' : '. Open in files'}`);
  btn.hidden = false;
}

el.chatFolder.addEventListener('click', () => {
  if (el.chatFolder.dataset.project) { openProjectPage(el.chatFolder.dataset.project); return; }
  el.filesSheet.classList.add('open');
  el.scrim.classList.add('open');
  browse(el.chatFolder.dataset.dir ?? '');
});

/* ---------------- file browser ---------------- */

/** The workspace folder's own name, as the root label of the file browser. */
function workspaceName() {
  const dir = state.status?.workspaceDir ?? '';
  return dir.split('/').filter(Boolean).pop() || 'Workspace';
}

async function browse(dir) {
  try {
    const listing = await api(`/api/files?dir=${encodeURIComponent(dir ?? '')}`);
    state.browseDir = listing.dir;
    // v93: the folder you're in, in the dialog-title type; the path to it muted above.
    const segs = [workspaceName(), ...(listing.dir ? listing.dir.split('/') : [])];
    el.filesPath.innerHTML = `${segs.length > 1 ? `<small><span dir="ltr">${escapeHtml(segs.slice(0, -1).join(' / '))}</span></small>` : ''}<b>${escapeHtml(segs.at(-1))}</b>`;
    el.filesPath.title = segs.join('/');
    el.filesUp.hidden = !listing.dir;
    // v93: the `@` menu's icons and two-line rows, in place of 📁 / 📄.
    el.fileList.innerHTML = listing.entries.length
      ? listing.entries
          .map((e) => `<div class="file-item"><button class="file-row${e.isDir ? ' dir' : ''}" type="button"
              data-path="${escapeHtml(e.path)}" data-dir="${e.isDir ? '1' : ''}">
            <span class="ac-ico" aria-hidden="true">${e.isDir ? ICONS.dir : ICONS.file}</span>
            <span class="file-text"><span class="fname">${escapeHtml(e.name)}</span>
            <span class="fmeta">${e.isDir ? 'Folder' : `${formatBytes(e.size)} · ${escapeHtml(relativeTime(e.modified))}`}</span></span>
          </button>${e.isDir
            ? `<button class="file-zip" type="button" data-zip="${escapeHtml(e.path)}" aria-label="Download ${escapeHtml(e.name)} as zip">${ZIP_ICON}</button>`
            : ''}</div>`)
          .join('')
      : '<div class="empty">Empty folder</div>';
  } catch (err) {
    el.fileList.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

const ZIP_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';

function downloadFile(relPath, row) {
  return saveFromServer(`/api/files/download?path=${encodeURIComponent(relPath)}`,
    relPath.split('/').pop(), row);
}

/** A folder as a zip. The workspace root is named as the header shows it. */
function downloadFolder(relDir, busyEl) {
  const name = `${relDir ? relDir.split('/').pop() : workspaceName()}.zip`;
  return saveFromServer(`/api/files/zip?dir=${encodeURIComponent(relDir)}`, name, busyEl);
}

/**
 * Fetch a file and hand it to the native share sheet.
 *
 * Never navigate to the download URL: in a standalone PWA that replaces the app
 * with iOS's document screen, which has no back affordance.
 */
async function saveFromServer(url, name, row) {
  row?.classList.add('busy');
  try {
    const res = await fetch(url);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try { detail = (await res.json()).error ?? detail; } catch { /* not json */ }
      throw new Error(detail);
    }
    const blob = await res.blob();
    const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });

    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (err) {
        // Cancelling the share sheet is not an error.
        if (err?.name === 'AbortError') return;
        // NotAllowedError ("Permission denied"): Chrome's Web Share accepts only an allowlist
        // of file types (no .md or .zip) but canShare() doesn't check it; Safari also refuses
        // once the tap's user activation has expired during the fetch. Fall back to a plain
        // download rather than failing.
        if (err?.name !== 'NotAllowedError') throw err;
      }
    }

    // Not `url`: a block-scoped `url` here shadows the parameter for the whole try block, so
    // fetch(url) above threw "Cannot access 'url' before initialization" on every download.
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  } catch (err) {
    if (err?.name !== 'AbortError') showError(`Download failed: ${err.message}`);
  } finally {
    row?.classList.remove('busy');
  }
}

/* ---------------- sessions ---------------- */

function relativeTime(iso) {
  const then = new Date(iso).getTime();
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function updateUnreadBadge() {
  paintInboxBadge();
}

/** Bucket a chat by age, the way every chat app does. Zero configuration. */
function dateBucket(iso) {
  const then = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = then.getTime();
  if (t >= startOfToday) return 'Today';
  if (t >= startOfToday - 86400000) return 'Yesterday';
  if (t >= startOfToday - 7 * 86400000) return 'Previous 7 days';
  if (t >= startOfToday - 30 * 86400000) return 'Previous 30 days';
  return 'Older';
}

/*
 * The chat list's label for a conversation's run. It follows runStatus, so a
 * turn blocked on a question or permission reads as waiting on you, not
 * working — the turn is technically open, but nothing moves until you answer.
 */
function rowStatus(c) {
  if (!c) return null;
  const status = runStatus(c);
  if (status === 'waiting') return { label: 'waiting on you', dot: '<i class="live waiting"></i>' };
  if (status === 'working') return { label: 'working…', dot: '<i class="live"></i>' };
  if (status === 'agent') return { label: bgLabel(c), dot: '<i class="live agent"></i>' };
  return null;
}

/*
 * What is running in the background, in plain words. A command Claude left
 * running (a dev server started in the background) is not an agent, and
 * calling it one made a quiet chat look busy with work that wasn't happening.
 */
const COMMAND_TASK_TYPES = new Set(['local_bash']);
function isCommandTask(t) { return COMMAND_TASK_TYPES.has(t?.type); }
function bgLabel(c) {
  const tasks = c?.bgTasks ?? [];
  if (tasks.length && tasks.every(isCommandTask)) {
    return tasks.length === 1 ? 'command running' : `${tasks.length} commands running`;
  }
  return 'agent running';
}

/**
 * The background banner: every live task on the chat on screen, each with a
 * Stop button. Without it, a command that never exits held the chat's
 * "running" state with no way to end it from the phone.
 */
function paintBgBanner(c = active()) {
  // v68: the list lives in the inspector's Activity pane; the now pill says
  // "1 command running" and opens it. The banner row was one more strip of
  // chrome above the transcript.
  $('bgBanner').hidden = true;
  const box = $('iaBg');
  const tasks = c?.sessionId ? c?.bgTasks ?? [] : [];
  box.innerHTML = tasks.map((t) => `<div class="bg-task">
      <span class="bg-kind">${isCommandTask(t) ? 'Command' : 'Agent'}</span>
      <span class="bg-desc">${escapeHtml(t.description || t.taskId)}</span>
      <button class="bg-stop" type="button" data-task="${escapeHtml(t.taskId)}">Stop</button>
    </div>`).join('');
}

$('iaBg').addEventListener('click', async (e) => {
  const btn = e.target.closest('.bg-stop');
  const c = active();
  if (!btn || !c?.sessionId) return;
  btn.disabled = true;
  btn.textContent = 'Stopping…';
  try {
    await api('/api/tasks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: c.sessionId, taskId: btn.dataset.task }),
    });
    // The server's background event removes the row; nothing to do here.
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Stop';
    showError(`Couldn't stop it: ${err.message}`);
  }
});

/** The drawer is rebuilt on open, so a closed drawer needs no refresh. */
function refreshSessionsIfOpen() {
  if (el.drawer.classList.contains('open')) refreshSessions();
  else renderTabs();
}

/* ---------------- tabs: open chats with live status ---------------- */

/*
 * Browser-style: a chat becomes a tab when you open or start it, and stays
 * until you close it. Order is the order opened. `title` is only a fallback
 * for tabs restored after a reload whose conversation isn't loaded yet —
 * loaded chats always show their live title.
 */
let tabs = [];            // [{ key, title }]
let lastTabKey = null;    // the active key at the last render
let tabDrag = null;       // gesture state while a tab is being pressed or dragged
let tabsDirty = false;    // a repaint was skipped mid-drag
const MAX_TABS = 10;

function tabTitle(t) {
  // v99: the chat list's title before the tab's stored one, so a chat renamed
  // elsewhere shows its new name here even before this device loads it.
  return convs.get(t.key)?.title ?? sessionCache.find((s) => s.id === t.key)?.title ?? t.title ?? 'Chat';
}

/**
 * Waiting outranks working, as in runStatus, then an unread reply. A tab
 * restored but not yet loaded has no run attached, so it is idle.
 */
function tabStatus(c) {
  if (!c) return 'idle';
  const s = runStatus(c);
  if (s === 'waiting' || s === 'working' || s === 'agent') return s;
  return c.unread ? 'unread' : 'idle';
}

/*
 * The empty chat boot always creates would otherwise be a phantom tab on
 * every load — the drawer hides it for the same reason. It shows only while
 * it is the chat on screen.
 */
function tabVisible(t) {
  const c = convs.get(t.key);
  if (!c) return true;
  if (c.sessionId || c.messages.length || c.streaming) return true;
  return t.key === activeKey;
}

/**
 * The open chats to draw. v99: none until the shared set is known
 * (`sync.tabsKnown`), so launch never draws a stale set and then takes it away.
 */
function shownTabs() {
  return sync.tabsKnown ? tabs.filter(tabVisible) : [];
}

function addTab(key, src = 'open') {
  if (tabs.some((t) => t.key === key)) return;
  tabs.push({ key, title: convs.get(key)?.title ?? null });
  logTab('add', key, src);
  // Over the cap: drop the oldest idle tab. Never the chat on screen, the tab
  // just added, or one working, waiting or holding an unread reply.
  while (tabs.length > MAX_TABS) {
    const victim = tabs.findIndex((t) => t.key !== activeKey && t.key !== key
      && tabStatus(convs.get(t.key)) === 'idle');
    if (victim === -1) break;
    logTab('remove', tabs[victim].key, 'over-cap');
    tabs.splice(victim, 1);
  }
  saveTabs();
}

/*
 * v99: every change to the open set, with where it came from, kept on the
 * device across reloads (Settings → Developer). A chat that reopens itself
 * ("ghost tab") is traced from here in one look rather than by inference.
 */
const TAB_LOG_KEY = 'aaa.tabLog';
const TAB_LOG_MAX = 20;

function logTab(op, key, src) {
  if (String(key).startsWith('new-')) return;   // unsaved chats are this device's alone
  try {
    const log = JSON.parse(localStorage.getItem(TAB_LOG_KEY) || '[]');
    const title = convs.get(key)?.title ?? tabs.find((t) => t.key === key)?.title
      ?? sessionCache.find((x) => x.id === key)?.title ?? null;
    log.unshift({ at: new Date().toISOString(), op, id: key, src, title });
    localStorage.setItem(TAB_LOG_KEY, JSON.stringify(log.slice(0, TAB_LOG_MAX)));
  } catch { /* private mode */ }
}

function readTabLog() {
  try { return JSON.parse(localStorage.getItem(TAB_LOG_KEY) || '[]'); } catch { return []; }
}

/* ---------------- open-chat marker (v99) ---------------- */

/*
 * Wherever a chat is listed outside the open set itself — history and search
 * rows, the project chain and one-offs, Inbox cards, project cards — an open
 * chat carries the grid icon and a faint tint (option D of four tried). The
 * mark is a class on an element naming its chat(s) in `data-om`, so a change
 * to the open set repaints it with a class toggle (`applyOpenMarks`), never a
 * refetch.
 */
const OPEN_MARK = '<i class="om-ic" role="img" aria-label="Open chat"><svg viewBox="0 0 24 24"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/></svg></i>';

function openIds() {
  return new Set(shownTabs().map((t) => t.key));
}

/** ` data-om="…"` plus the starting class, for a row about these chats. */
function omAttrs(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  const open = openIds();
  return { attr: ` data-om="${escapeHtml(list.join(' '))}"`, cls: list.some((id) => open.has(id)) ? ' is-open' : '' };
}

function applyOpenMarks(root = document) {
  const open = openIds();
  for (const n of root.querySelectorAll('[data-om]')) {
    n.classList.toggle('is-open', n.dataset.om.split(' ').some((id) => open.has(id)));
  }
}

/* ---------------- open chats grid (v69) ---------------- */

/*
 * The open tabs as cards: folder, title, the last thing Claude said, and a
 * status chip. Anything waiting on you sorts first; otherwise tab order. A
 * card for a tab restored but not yet loaded has only what the chat list knows
 * (title, folder, time) — loading every open chat to draw a snippet would cost
 * a transcript fetch per card.
 */
const GRID_STATUS = { waiting: 'Answer', working: 'Working', unread: 'New reply' };

function lastSaid(c) {
  for (let i = (c?.messages.length ?? 0) - 1; i >= 0; i -= 1) {
    const m = c.messages[i];
    if (m.role === 'assistant' && m.text?.trim()) {
      // Plain words for a preview: markdown marks and link targets are noise here.
      const plain = m.text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[#*_`>|~]+/g, '')
        .replace(/^\s*[-+]\s+/gm, '');
      return oneLine(plain).slice(0, 180);
    }
  }
  return '';
}

function convFolder(c, sess) {
  if (c?.messages.length && state.status?.workspaceDir) {
    folderMatchersNow();
    return inferFolder(c.messages, matchers);
  }
  return sess?.folder ?? null;
}

/**
 * Open tabs in tab order. v95: a chat waiting on you no longer jumps to the
 * front (your dragged order sticks; status shows on the tile).
 */
function gridOrder() {
  return shownTabs();
}

/*
 * One open chat as a tile (v69 phone grid; v77 also the Chats hub on wide
 * screens). Line 1 is where it belongs — the project and part, else the
 * folder. The last line falls back to the list's copy (v77 server: chats from
 * the last week), so tiles for chats not loaded on this device aren't blank.
 */
function openTileHtml(t) {
  const c = convs.get(t.key);
  const sess = sessionCache.find((s) => s.id === t.key);
  const status = tabStatus(c);
  const chip = status === 'agent' ? bgLabel(c) : GRID_STATUS[status]
    ?? (sess?.lastModified ? relativeTime(sess.lastModified) : '');
  const projId = c?.projectId ?? sess?.project ?? null;
  const where = projId
    ? projTagHtml(projId, sess ? chainLabel(sess) : '')
    : escapeHtml(convFolder(c, sess) ?? '');
  const todos = c ? openTodoCount(c) : (todoCounts.get(t.key) ?? 0);
  const snip = lastSaid(c) || sess?.lastLine || '';
  return `<div class="cg-card ${status}${t.key === activeKey ? ' active' : ''}" data-key="${escapeHtml(t.key)}" data-drag-id="${escapeHtml(t.key)}">
    <span class="oc-grip cg-grip" aria-hidden="true">${GRIP_ICON}</span>
    <button class="cg-open" type="button">
      <span class="cg-folder">${where}</span>
      <span class="cg-title">${escapeHtml(tabTitle(t))}</span>
      <span class="cg-snip">${escapeHtml(snip)}</span>
      <span class="cg-status">${status !== 'idle' && status !== 'unread' ? '<i class="cg-dot"></i>' : ''}${escapeHtml(chip)}${
        todos ? ` · ${todos} step${todos === 1 ? '' : 's'}` : ''}</span>
    </button>
    <button class="cg-close" type="button" aria-label="Close ${escapeHtml(tabTitle(t))}">×</button>
  </div>`;
}

function paintGrid() {
  el.cgCards.innerHTML = gridOrder().map(openTileHtml).join('') || '<div class="empty">No open chats.</div>';
}

/* ---------------- hubs and the quick switcher (v77, wide screens) ---------------- */

/*
 * On wide screens the sidebar is navigation plus the open chats; Inbox,
 * Projects, Chats and Agents open as a page over the chat column, where there
 * is room for tiles. The phone keeps the drawer. Rather than render each view
 * twice, the drawer's search row, list and archive toggle MOVE into the hub
 * (event listeners travel with the nodes), so every view renderer and click
 * handler is shared.
 */
const HUB_TITLES = { inbox: 'Inbox', projects: 'Projects', chats: 'Chats', agents: 'Agents' };
function placeList() {
  const into = isDesktop() ? el.hubBody : el.drawer;
  if (el.sessionList.parentElement === into) return;
  for (const n of [el.chatSearch.closest('.search-row'), el.sessionList, el.archToggle]) into.appendChild(n);
}

function hubOpen() { return !el.hub.hidden; }

function openHub(view = state.view) {
  if (!isDesktop()) { openDrawer(); return; }
  closeSheet();   // v93: navigating leaves no dialog behind
  closeProjectPage();
  state.view = view;
  syncViewSeg();
  $('hubTitle').textContent = HUB_TITLES[view] ?? 'Chats';
  el.hub.hidden = false;
  document.body.classList.add('hub-on');
  el.sessionList.scrollTop = 0;
  refreshSessions();
}

function closeHub() {
  if (el.hub.hidden) return;
  el.hub.hidden = true;
  document.body.classList.remove('hub-on');
}

$('hubBack').addEventListener('click', closeHub);
$('hubRefresh').addEventListener('click', () => refreshSessions());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && hubOpen() && el.projPage.hidden && !document.querySelector('.sheet.open:not(.todo-sheet)')) closeHub();
});

/** The sidebar's open chats: one line each, the whole width for the title. */
function paintOpenSwitch() {
  if (!isDesktop() || dragBusy(el.openSwitch)) return;
  // An empty chat not yet sent has nothing to switch to.
  const order = shownTabs().filter((t) => (convs.get(t.key)?.sessionId || !t.key.startsWith('new-') || convs.get(t.key)?.messages.length));
  const byId = new Map(sessionCache.map((s) => [s.id, s]));
  const rows = order.map((t) => {
    const c = convs.get(t.key);
    const sess = byId.get(t.key);
    const status = tabStatus(c);
    const projId = c?.projectId ?? sess?.project ?? null;
    const sub = projId
      ? projTagHtml(projId, sess ? chainLabel(sess) : '')
      : escapeHtml(convFolder(c, sess) ?? '');
    const label = status === 'agent' ? bgLabel(c) : GRID_STATUS[status] ?? '';
    const isActive = t.key === activeKey && !hubOpen() && el.projPage.hidden;
    return `<div class="os-row ${status}${isActive ? ' active' : ''}" data-key="${escapeHtml(t.key)}" data-drag-id="${escapeHtml(t.key)}">
      <span class="oc-grip" aria-hidden="true">${GRIP_ICON}</span>
      <button class="os-open" type="button">
        <span class="os-top"><i class="os-dot" aria-hidden="true"></i><b>${escapeHtml(tabTitle(t))}</b></span>
        <span class="os-sub">${label ? `<span class="os-flag">${escapeHtml(label)}</span>` : ''}${sub}</span>
      </button>
      <button class="oc-close" type="button" aria-label="Close ${escapeHtml(tabTitle(t))}">×</button>
    </div>`;
  });
  el.openSwitch.innerHTML = `<div class="list-head os-head"><span>Open · ${order.length}</span>
      <button class="pj-link" type="button" data-os="all">All chats</button></div>
    <div class="os-list">${rows.join('') || '<div class="os-empty">No open chats.</div>'}</div>`;
}

el.openSwitch.addEventListener('click', (e) => {
  if (e.target.closest('[data-os="all"]')) { openHub('chats'); return; }
  const row = e.target.closest('.os-row');
  if (!row) return;
  const key = row.dataset.key;
  if (e.target.closest('.oc-close')) { closeTab(key); paintOpenSwitch(); if (hubOpen()) paintSessions(sessionCache); return; }
  closeHub();
  closeProjectPage();
  if (key === activeKey) paintOpenSwitch();
  else openTab(key);
});

dragList(el.openSwitch, {
  item: '.os-row[data-drag-id]',
  onSettle: () => paintOpenSwitch(),
  onDrop(id, beforeId) {
    if (moveTab(id, beforeId)) renderTabs();
  },
});

function openGrid() {
  el.chatGrid.hidden = false;
  paintGrid();
  // The list knows folders and times for tabs that aren't loaded yet.
  if (!sessionCache.length) refreshSessions().then(paintGrid).catch(() => {});
}
function closeGrid() { el.chatGrid.hidden = true; }

/* v95: drag the phone's open-chat tiles into order — the shared tab order. */
dragList(el.cgCards, {
  item: '.cg-card[data-drag-id]',
  onSettle: () => paintGrid(),
  onDrop(id, beforeId) {
    if (moveTab(id, beforeId)) renderTabs();
  },
});

el.cgCards.addEventListener('click', (e) => {
  const card = e.target.closest('.cg-card');
  if (!card || e.target.closest('.oc-grip')) return;
  const key = card.dataset.key;
  if (e.target.closest('.cg-close')) { closeTab(key); paintGrid(); return; }
  closeGrid();
  openTab(key);
});

// The Chats hub's open tiles (v77): same cards, inside the shared list.
el.sessionList.addEventListener('click', (e) => {
  const card = e.target.closest('.cg-card');
  if (!card || e.target.closest('.oc-grip')) return;
  const key = card.dataset.key;
  if (e.target.closest('.cg-close')) { closeTab(key); paintSessions(sessionCache); return; }
  closeHub();
  if (key === activeKey) paintOpenSwitch();
  else openTab(key);
});
$('cgClose').addEventListener('click', closeGrid);
$('cgAll').addEventListener('click', () => { closeGrid(); openDrawer(); });
$('cgNew').addEventListener('click', () => { closeGrid(); newSession(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.chatGrid.hidden) closeGrid(); });

/** A new chat is keyed `new-N` until the server names it; keep its tab in place. */
function retargetTab(from, to) {
  const t = tabs.find((x) => x.key === from);
  if (t) t.key = to;
  saveTabs();
}

/**
 * Close a tab. The conversation itself is untouched — a closed tab is only
 * off the strip, and reopens from the drawer. Busy tabs can be closed too
 * (a deliberate choice): the run carries on server-side, and the tab
 * returns when you open the chat or a launch finds it still running.
 */
/** Highlight the chat on screen in the drawer without refetching the list. */
function markActiveRow() {
  const id = active()?.sessionId ?? null;
  for (const row of el.sessionList.querySelectorAll('.session-row')) {
    row.classList.toggle('active', Boolean(id) && (row.dataset.id === id || row.dataset.key === activeKey));
  }
}

function closeTab(key) {
  const closing = convs.get(key);
  if (closing) closing.view = null;   // its kept transcript is no longer needed
  const shown = tabs.filter(tabVisible);
  const pos = shown.findIndex((t) => t.key === key);
  logTab('remove', key, 'close');
  tabs = tabs.filter((t) => t.key !== key);
  saveTabs();
  if (key === activeKey) {
    const next = shown[pos + 1] ?? shown[pos - 1];
    if (next) openTab(next.key);
    else newSession();
    return;
  }
  renderTabs();
}

async function openTab(key) {
  if (key === activeKey) return;
  if (convs.has(key)) { switchTo(key); freshen(convs.get(key), { force: true }); return; }
  // Restored after a reload: load it from disk. If the transcript is gone,
  // the tab has nothing to point at.
  await openSession(key);
  if (!convs.has(key)) {
    logTab('remove', key, 'missing');
    tabs = tabs.filter((t) => t.key !== key);
    saveTabs();
    renderTabs();
  }
}

/** Tabs worth persisting: a chat not yet saved has nothing to reopen. */
function savedTabs() {
  return tabs.filter((t) => convs.get(t.key)?.sessionId ?? !t.key.startsWith('new-'));
}

function writeLocalTabs() {
  try {
    const out = savedTabs().map((t) => ({ id: t.key, title: tabTitle(t) }));
    localStorage.setItem(TABS_KEY, JSON.stringify(out));
  } catch { /* private mode */ }
}

function saveTabs() {
  writeLocalTabs();
  scheduleTabPush();
  applyOpenMarks();
}

function loadTabs() {
  try {
    const saved = JSON.parse(localStorage.getItem(TABS_KEY) || '[]');
    tabs = (Array.isArray(saved) ? saved : [])
      .filter((t) => t && typeof t.id === 'string' && t.id)
      .slice(0, MAX_TABS)
      .map((t) => ({ key: t.id, title: typeof t.title === 'string' ? t.title : null }));
  } catch {
    tabs = [];
  }
}

/* ---------------- cross-device sync ---------------- */

/*
 * Open tabs and preferences are shared by every device through
 * /api/ui-state; localStorage stays as the offline copy and the first paint.
 *
 * Pull: on launch, when the app comes back to the foreground, and every
 * SYNC_POLL_MS while it is on screen. The server's `rev` also moves on a
 * rename, pin, group or archive, so the chat list reloads when one happens
 * elsewhere — previously that only showed after opening the drawer.
 *
 * Push: tabs go up as a diff against what this device last saw (opened,
 * closed, order), never as a whole list, so a stale device can't reopen tabs
 * another one just closed. The chat on screen is NOT shared — each device
 * keeps its own.
 */

function stableJson(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return `{${Object.keys(v).sort().map((k) => `${k}:${stableJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? '');
}

async function putUiState(body) {
  sync.epoch += 1;
  try {
    const st = await api('/api/ui-state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    adoptRemote(st);
  } catch {
    // Offline or the server is restarting. Nothing is marked as sent, so the
    // next change re-diffs against the last confirmed state and carries this one.
  } finally {
    // v99: a pull begun while this was in flight can carry the state from
    // before it (its GET overtook the PUT). Adopting that undid the change: a
    // chat just closed came back open, and stayed open, since the stale set
    // became the new base. Bumped again here, any such pull is discarded;
    // this reply already carried the newer state.
    sync.epoch += 1;
  }
}

function pushPrefs(patch) {
  if (!sync.ready) return;
  const diff = {};
  for (const [k, v] of Object.entries(patch)) {
    if (stableJson(sync.prefs[k]) !== stableJson(v)) diff[k] = v;
  }
  if (Object.keys(diff).length) putUiState({ prefs: diff });
}

function scheduleTabPush() {
  if (!sync.ready) return;
  clearTimeout(sync.tabTimer);
  sync.tabTimer = setTimeout(pushTabs, 400);
}

function pushTabs() {
  sync.tabTimer = null;
  const local = savedTabs();
  const ids = local.map((t) => t.key);
  const known = (t) => convs.get(t.key)?.title ?? t.title ?? null;
  const add = local.filter((t) => !sync.base.includes(t.key)).map((t) => ({ id: t.key, title: known(t) }));
  const remove = sync.base.filter((id) => !ids.includes(id));
  const titles = local
    .filter((t) => known(t) && sync.titles.get(t.key) !== known(t))
    .map((t) => ({ id: t.key, title: known(t) }));
  const reordered = ids.filter((id) => sync.base.includes(id)).join()
    !== sync.base.filter((id) => ids.includes(id)).join();
  if (!add.length && !remove.length && !titles.length && !reordered) {
    // Nothing of ours to send: take the server's set that arrived meanwhile.
    const held = sync.heldTabs;
    sync.heldTabs = null;
    if (held) applyRemoteTabs(held);
    return;
  }
  sync.heldTabs = null;   // the reply to this push is newer
  putUiState({ tabs: { add, remove, order: ids, titles } });
}

/**
 * Take the server's copy. Reloads the chat list when chat metadata moved —
 * checked on every reply, push or pull, since either can be the first to carry
 * a change made on another device.
 */
function adoptRemote(st) {
  sync.rev = st.rev;
  const metaMoved = sync.metaRev !== null && st.metaRev !== sync.metaRev;
  sync.metaRev = st.metaRev ?? null;
  if (metaMoved) {
    refreshSessions();
    // A task edited on another device, or by Claude's plan at turn end.
    if (todoSheetOpen()) loadTodos(active()).then(renderTodoSheet).catch(() => {});
  }
  applyRemotePrefs(st.prefs ?? {});
  if (st.projects) applyProjectsSetting(st.projects);
  if (st.seen) adoptSeen(st.seen);
  if (st.orders && typeof st.orders === 'object') adoptOrders(st.orders);
  // A local change is queued and the server hasn't seen it: adopting now would
  // rebase it away. The push carries it and its reply is adopted instead.
  //
  // v99: held, not dropped. A repaint queues a push even when nothing changed
  // (renderTabs → saveTabs), and that push then sends nothing, so there was no
  // reply to adopt — while `sync.rev` above already said "seen". The other
  // device's change was lost until the next one (found by the live-sync test).
  if (!Array.isArray(st.tabs)) return;
  if (sync.tabTimer) { sync.heldTabs = st.tabs; return; }
  sync.heldTabs = null;
  applyRemoteTabs(st.tabs);
}

/** v95: the server's saved orders. Repaints only when they actually moved. */
function adoptOrders(remote) {
  // A server that has never stored any (first run after the restart) takes this
  // device's instead of wiping them. Once per launch, as with prefs.
  if (!Object.keys(remote).length && Object.keys(uiOrders).length && !sync.ordersSeeded) {
    sync.ordersSeeded = true;
    putUiState({ orders: uiOrders });
    return;
  }
  if (stableJson(remote) === stableJson(uiOrders)) return;
  uiOrders = remote;
  try { localStorage.setItem(ORDERS_KEY, JSON.stringify(uiOrders)); } catch { /* full or private mode */ }
  if (!dragBusy(el.sessionList)) paintSessions(sessionCache);
  if (!el.projPage.hidden && proj.open && !dragBusy(el.ppBody)) paintProjectPage();
}

/** Save one list's dragged order, here and for every device. */
function saveOrder(key, ids) {
  uiOrders = { ...uiOrders, [key]: ids };
  try { localStorage.setItem(ORDERS_KEY, JSON.stringify(uiOrders)); } catch { /* full or private mode */ }
  return putUiState({ orders: { [key]: ids } });
}

function applyRemoteTabs(remote) {
  try { localStorage.setItem(TABS_SYNCED_KEY, String(Date.now())); } catch { /* private mode */ }
  sync.base = remote.map((t) => t.id);
  sync.titles = new Map(remote.map((t) => [t.id, t.title]));
  const saved = new Set(savedTabs().map((t) => t.key));
  const old = new Map(tabs.map((t) => [t.key, t]));
  const next = remote.map((r) => {
    const t = old.get(r.id) ?? { key: r.id, title: r.title };
    if (r.title && !convs.has(r.id)) t.title = r.title;
    return t;
  });
  // Unsaved chats (new-N) are this device's alone; keep them where they are.
  next.push(...tabs.filter((t) => !saved.has(t.key)));
  const removed = tabs.filter((t) => !next.some((n) => n.key === t.key)).map((t) => t.key);
  for (const key of removed) logTab('remove', key, 'remote');   // logged while its title is still known
  const same = next.length === tabs.length && next.every((t, i) => t === tabs[i]);
  tabs = next;
  for (const t of next) if (!old.has(t.key)) logTab('add', t.key, 'remote');
  writeLocalTabs();
  if (!same) renderTabs();
}

function applyRemotePrefs(p) {
  // Keys the server has never stored: this device seeds them. That is the
  // migration path — the first device to run this build donates its settings.
  const local = {
    model: state.model || '',
    effort: state.effort || '',
    permissionMode: state.permissionMode || '',
    runAgent: state.runAgent ?? '',
    font: loadFont(),
    status: { ...statusPrefs },
  };
  const seed = {};
  for (const k of Object.keys(local)) if (!(k in p)) seed[k] = local[k];

  sync.prefs = { ...p };
  if ('model' in p) state.model = p.model || '';
  if ('effort' in p) state.effort = p.effort || '';
  if ('permissionMode' in p) state.permissionMode = p.permissionMode || 'auto';
  if ('runAgent' in p) state.runAgent = p.runAgent || null;
  writeLocalPrefs();
  if ('readingFont' in p && p.readingFont !== loadFont()) {
    applyFont(p.readingFont);
    try { localStorage.setItem(FONT_KEY, p.readingFont || 'literata'); } catch { /* private mode */ }
  }
  $('fontSel').value = loadFont();
  if (p.status && stableJson({ ...DEFAULT_STATUS_PREFS, ...p.status }) !== stableJson(statusPrefs)) {
    statusPrefs = { ...DEFAULT_STATUS_PREFS, ...p.status };
    try { localStorage.setItem(STATUS_PREFS_KEY, JSON.stringify(statusPrefs)); } catch { /* private mode */ }
    syncStatusControls();
    applyStatus();
  }
  const agentSel = $('agentSel');
  if (agentSel && [...agentSel.options].some((o) => o.value === (state.runAgent ?? ''))) {
    agentSel.value = state.runAgent ?? '';
  }
  updateRunBar();
  updateHeaderMeta();

  // Once per launch. Re-seeding on every reply would loop forever, one request
  // after another, if the server ever declined to store a value.
  if (Object.keys(seed).length && !sync.seeded) {
    sync.seeded = true;
    putUiState({ prefs: seed });
  }
}

async function pullSync() {
  const epoch = sync.epoch;
  let st;
  try {
    st = await api('/api/ui-state');
  } catch {
    return;
  }
  if (epoch !== sync.epoch) return;   // a push went out meanwhile; its reply is newer
  const first = !sync.ready;
  sync.ready = true;
  if (!first && st.rev === sync.rev) {   // nothing changed anywhere
    // v99: so this device's open set is confirmed current as of now.
    if (!sync.heldTabs) try { localStorage.setItem(TABS_SYNCED_KEY, String(Date.now())); } catch { /* private mode */ }
    return;
  }
  adoptRemote(st);
  // Never stored any tabs: this device's become the shared set.
  if (first && st.tabs === null) scheduleTabPush();
}

setInterval(() => {
  if (document.visibilityState === 'visible') { pullSync(); fetchInbox(); }
}, SYNC_POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  pullSync();
  // v99: an iOS app held in memory comes back showing what it showed when it
  // left. The chat on screen is checked at once, not on the next open.
  freshen(active(), { force: true });
  refreshSessions();
});
window.addEventListener('focus', () => pullSync());

const TAB_DOT = {
  waiting: '<i class="live waiting"></i>',
  working: '<i class="live"></i>',
  agent: '<i class="live agent"></i>',
  unread: '<i class="tab-dot unread"></i>',
  idle: '<i class="tab-dot idle"></i>',
};
const TAB_STATUS_LABEL = {
  waiting: 'waiting on you', working: 'working', agent: 'agent running', unread: 'new reply', idle: 'idle',
};

/**
 * Move a tab so it sits before `beforeKey` (or last when null). Works on the
 * full list, hidden tabs included, so an invisible blank chat keeps its slot
 * relative to its neighbours rather than being shuffled to the end.
 */
function moveTab(key, beforeKey) {
  if (key === beforeKey) return false;
  const from = tabs.findIndex((t) => t.key === key);
  if (from === -1) return false;
  const before = tabs.map((t) => t.key).join();
  const [t] = tabs.splice(from, 1);
  const to = beforeKey == null ? -1 : tabs.findIndex((x) => x.key === beforeKey);
  if (to === -1) tabs.push(t); else tabs.splice(to, 0, t);
  if (tabs.map((x) => x.key).join() === before) return false;
  saveTabs();
  return true;
}

/** Pure DOM, no network — cheap enough to run on every status change. */
function renderTabs() {
  // Rebuilding mid-drag would pull the tab out from under your finger.
  if (tabDrag?.active) { tabsDirty = true; return; }
  const shown = shownTabs();
  // v69: the strip is retired — the open-chats grid (phone) and the chat
  // list's "Open" section (both) show the same tabs. The strip's markup and
  // drag code stay, unused, until the redesign settles.
  el.chatsCount.hidden = shown.length < 2;
  el.chatsCount.textContent = String(shown.length);
  if (!el.chatGrid.hidden) paintGrid();
  paintOpenSwitch();
  el.tabStrip.hidden = true;
  if (el.tabStrip.hidden) { el.tabStrip.innerHTML = ''; saveTabs(); return; }
  el.tabStrip.innerHTML = shown.map((t) => {
    const c = convs.get(t.key);
    const status = tabStatus(c);
    const title = tabTitle(t);
    const todos = c ? openTodoCount(c) : (todoCounts.get(t.key) ?? 0);
    const todoNote = todos ? `, ${todos} open task${todos === 1 ? '' : 's'}` : '';
    return `<div class="tab${t.key === activeKey ? ' active' : ''} ${status}" data-key="${escapeHtml(t.key)}">
      <button class="tab-open" type="button" aria-label="${escapeHtml(`${title} — ${status === 'agent' ? bgLabel(c) : TAB_STATUS_LABEL[status]}${todoNote}`)}">
        ${TAB_DOT[status]}<span>${escapeHtml(title)}</span>${todos ? `<i class="todo-pill">${todos}</i>` : ''}
      </button><button class="tab-close" type="button" aria-label="Close tab">×</button>
    </div>`;
  }).join('');
  // Bring the current tab into view only when the chat changed: a status
  // repaint must not yank the strip back while you are scrolling through it.
  // scrollLeft rather than scrollIntoView, which can scroll ancestors too.
  if (activeKey !== lastTabKey) {
    lastTabKey = activeKey;
    const cur = el.tabStrip.querySelector('.tab.active');
    if (cur) {
      const left = cur.offsetLeft - el.tabStrip.offsetLeft;
      const right = left + cur.offsetWidth;
      const view = el.tabStrip;
      if (left < view.scrollLeft) view.scrollLeft = left - 10;
      else if (right > view.scrollLeft + view.clientWidth) view.scrollLeft = right - view.clientWidth + 10;
    }
  }
  saveTabs();   // keeps restored titles current after a rename
}

/*
 * v73: the time sits on the title line, so line 2 has room for where the chat
 * belongs — a project tag (short name, Part N / One-off; `projTagHtml`) or the
 * working folder — and may wrap to two lines instead of being cut off (the
 * drawer is 300px on iPad landscape). `open` draws it as an Open-section card:
 * grip, status rule and × to close.
 */
function sessionRowHtml(s, c, { open = false, drag = false } = {}) {
  const rs = rowStatus(c);
  const status = c ? runStatus(c) : 'idle';   // not runStatus(undefined): that defaults to the active chat
  const where = s.project
    ? projTagHtml(s.project, chainLabel(s))
    : s.folder ? `<span class="s-folder">${escapeHtml(s.folder)}</span>` : '';
  const flags = [rs ? `<span class="s-flag ${status}">${escapeHtml(rs.label)}</span>` : '',
    isUnread(s, c) ? '<span class="s-flag unread">new reply</span>' : ''].join('');
  const id = escapeHtml(s.id);
  const st = open ? status : '';
  // v99: the Open section is the open set itself; every other row carries the mark.
  const om = open ? { attr: '', cls: '' } : omAttrs(s.id);
  return `<div class="session-row${open ? ` open-card ${st}` : ''}${s.id === active()?.sessionId ? ' active' : ''}${isUnread(s, c) ? ' unread' : ''}${om.cls}"
      data-key="${id}" data-id="${id}"${open || drag ? ` data-drag-id="${id}"` : ''}${om.attr}>
    ${open || drag ? `<span class="oc-grip" aria-hidden="true">${GRIP_ICON}</span>` : ''}
    <button class="session" type="button">
      <span class="s-top"><b>${rs ? rs.dot : ''}${open ? '' : OPEN_MARK}${s.pinned ? '<i class="pin">•</i>' : ''}${escapeHtml(s.title)}${
        s.openTodos ? `<i class="todo-pill" aria-label="${s.openTodos} open tasks">${s.openTodos}</i>` : ''}</b>
        <time datetime="${escapeHtml(s.lastModified ?? '')}">${escapeHtml(s.lastModified ? shortWhen(s.lastModified) : '')}</time></span>
      <span class="s-sub">${where}${flags}</span>
    </button>
    ${open ? '<button class="oc-close" type="button" aria-label="Close — moves it back to the history below">×</button>' : ''}
    <button class="row-menu" type="button" aria-label="Chat actions">⋯</button>
  </div>`;
}

/** "2h", "3d", "now": the title line's compact time. */
function shortWhen(iso) {
  return relativeTime(iso).replace(/ ago$/, '').replace('just now', 'now');
}

/*
 * Calls made while a refresh is in flight are merged into one follow-up run,
 * so the result still reflects any change that prompted them. Boot used to
 * fire four overlapping fetches of the whole list.
 */
let refreshing = null;
let refreshAgain = false;

function refreshSessions() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      await refreshSessionsOnce();
    } while (refreshAgain);
  })().finally(() => { refreshing = null; });
  return refreshing;
}

/*
 * The list is blank until the first answer, which after a service restart is
 * a few seconds of reading transcripts. Say so, rather than look broken.
 */
const LIST_SLOW_MS = 2500;

function showListLoading() {
  if (sessionCache.length || el.sessionList.children.length) return null;
  el.sessionList.innerHTML = '<div class="loading list-loading"><i class="dot"></i><span>Loading chats…</span></div>';
  return setTimeout(() => {
    const label = el.sessionList.querySelector('.list-loading span');
    if (label) label.textContent = 'Reading chat history — the first load after a restart takes a few seconds…';
  }, LIST_SLOW_MS);
}

/*
 * v79: paint first, refresh behind. A view switch paints at once from what is
 * already in memory, then the network refresh repaints only if something
 * actually changed. Switching view used to wait on the whole chat list (280 KB
 * before v79's gzip) and, for Agents, on a `claude agents` shell-out.
 */
let listSig = '';
let liveTasks = null;   // last /api/tasks answer, for the Agents view's "running now" line

async function refreshSessionsOnce() {
  renderTabs();
  const view = state.view;
  // 1. Now: from memory (or, on a cold launch, the device copy).
  if (!sessionCache.length) await paintFromDevice();
  else if (view !== 'projects' || proj.data) await paintSessions(sessionCache, view === 'projects' ? Promise.resolve(proj.data) : null);

  // 2. Behind: everything this view shows, in parallel.
  const projects = view === 'projects' || !proj.data ? loadProjects() : null;
  projects?.catch(() => {});   // handled where it is awaited
  const extras = view === 'agents' ? refreshAgentData() : view === 'inbox' ? fetchInbox({ paint: false }) : null;
  const slow = showListLoading();
  let sessions;
  try {
    ({ sessions } = await api('/api/sessions'));
    if (!projectsOn()) sessions = sessions.map(withoutProject);
  } catch (err) {
    clearTimeout(slow);
    // Keep a painted list (the device copy) rather than replace it with an error.
    if (!sessionCache.length) el.sessionList.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
    return;
  }
  clearTimeout(slow);
  await Promise.all([projects, extras].map((p) => p?.catch(() => {})));
  // Unchanged data and the same view: what is on screen is already right.
  const sig = JSON.stringify([view, sessions, view === 'projects' ? proj.data : null, view === 'agents' ? [state.agents, liveTasks] : null]);
  const same = sig === listSig && sessionCache.length;
  listSig = sig;
  if (!same) {
    store.set('sessions', sessions);
    if (state.view === view) await paintSessions(sessions, view === 'projects' ? Promise.resolve(proj.data) : null);
    else sessionCache = sessions;
  }
  if (!prefetchQueued) {
    prefetchQueued = true;
    setTimeout(prefetchTabs, 3000);
    // So the first switch to Projects or Agents also paints at once.
    setTimeout(() => { if (!proj.data) loadProjects().catch(() => {}); if (!state.agents) refreshAgentData().catch(() => {}); }, 1500);
  }
}

/** Agents and what is running now, fetched together; the view paints from these. */
async function refreshAgentData() {
  const [agents, tasks] = await Promise.all([
    loadAgents(),
    api('/api/tasks').then((d) => d.sessions ?? []).catch(() => liveTasks ?? []),
  ]);
  liveTasks = tasks;
  return agents;
}

/*
 * Open tabs not yet loaded on this device, fetched once in the background so
 * tapping one paints from the device copy. One at a time, after launch has
 * settled, and only when the copy is missing or older than the list says.
 */
let prefetchQueued = false;

async function prefetchTabs() {
  const byId = new Map(sessionCache.map((s) => [s.id, s]));
  for (const t of tabs.slice(0, store.MAX_TRANSCRIPTS)) {
    const sess = byId.get(t.key);
    if (!sess || convs.has(t.key)) continue;
    const copy = await store.getTranscript(t.key);
    if (copy?.lastModified === sess.lastModified) continue;
    try {
      await store.putTranscript(t.key, await api(`/api/sessions/${encodeURIComponent(t.key)}`));
    } catch {
      return;   // offline or failing: try again next launch
    }
  }
}

let paintedFromDevice = false;

async function paintFromDevice() {
  if (paintedFromDevice) return;
  paintedFromDevice = true;
  const [sessions, projects, inboxCopy] = await Promise.all([store.get('sessions'), store.get('projects'), store.get('inbox')]);
  // v99: the Inbox from the device copy, unless the network already answered.
  if (inboxCopy && !inbox.items.length && !inbox.inflight) adoptInbox(inboxCopy, { paint: false });
  if (!Array.isArray(sessions) || !sessions.length || sessionCache.length) return;
  if (projects && !proj.data) proj.data = projects;
  // The projects view needs its list too; without a device copy, wait for the network.
  if (state.view === 'projects' && !proj.data) return;
  await paintSessions(sessions, state.view === 'projects' ? Promise.resolve(proj.data) : null);
}

async function paintSessions(sessions, projects) {
  if (dragBusy(el.sessionList)) { sessionCache = sessions; return; }   // repainted when the drag settles
  try {
    const live = new Map();
    for (const c of convs.values()) if (c.sessionId) live.set(c.sessionId, c);
    noteTodoCounts(sessions, live);
    paintInboxBadge();

    // A rename on another device: the list has the new name, an open chat
    // still holds the old one. v9: also while a turn is running or waiting on
    // you (a chat waiting on an approval stays "streaming" for as long as you
    // take, so its header never caught up). Only a title being typed here is left alone.
    let retitled = false;
    for (const sess of sessions) {
      const c = live.get(sess.id);
      if (!c || !sess.title || c.title === sess.title) continue;
      if (c.key === activeKey && el.title.querySelector('.title-input')) continue;
      c.title = sess.title;
      retitled = true;
      if (c.key === activeKey) el.title.textContent = sess.title;
    }
    if (retitled) renderTabs();
    // v99: the chat on screen moved on elsewhere (the list is newer than our copy).
    const onScreen = active();
    const listedNow = onScreen?.sessionId ? sessions.find((x) => x.id === onScreen.sessionId) : null;
    if (listedNow?.lastModified && onScreen.knownModified && listedNow.lastModified > onScreen.knownModified) freshen(onScreen);
    // Joined or left a project on another device (or via a learned rule).
    for (const sess of sessions) {
      const c = live.get(sess.id);
      if (c && (c.projectId !== sess.project || c.part !== sess.part)) {
        applyProjectFields(c, sess);
        if (c.key === activeKey) paintFolder(c);
      }
    }

    paintOpenSwitch();
    const q = state.chatQuery.trim().toLowerCase();

    if (state.view === 'inbox') {
      renderInboxView(sessions, q, live);
      return;
    }
    if (state.view === 'agents') {
      await renderAgentsView(sessions, q);
      return;
    }
    if (state.view === 'projects') {
      await renderProjectsView(sessions, q, live, projects);
      return;
    }

    const visible = sessions.filter((s) => {
      if (s.archived !== state.showArchived) return false;
      // Scheduled agent runs live in the Agents view. One agent running
      // every hour or two adds a dozen or more a day, burying real conversations.
      if (s.agent) return false;
      // Aborted runs leave 0-message transcripts; they are noise, not history.
      if (!s.messageCount && !live.has(s.id)) return false;
      if (q && !s.title.toLowerCase().includes(q)) return false;
      if (state.onlyTodos && !s.openTodos) return false;
      return true;
    });

    const rows = [];

    // A conversation that hasn't been saved yet is only listed while it is
    // actually working — otherwise the always-present empty chat renders as a
    // phantom row under the New chat button.
    for (const c of convs.values()) {
      if (c.sessionId || !c.streaming) continue;
      const rs = rowStatus(c);
      rows.push(`<div class="session-row${c.key === activeKey ? ' active' : ''}" data-key="${escapeHtml(c.key)}">
        <button class="session" type="button">
          <b>${rs.dot}${escapeHtml(c.title)}</b><i>${rs.label}</i>
        </button>
      </div>`);
    }

    // v69: open tabs first, as their own section (the tab strip is gone).
    // Not while searching or filtering: then the list is the results.
    const openIds = new Set();
    if (!q && !state.onlyTodos && !state.showArchived) {
      const byId = new Map(sessions.map((s) => [s.id, s]));
      const open = shownTabs().map((t) => byId.get(t.key)).filter(Boolean);
      for (const s of open) openIds.add(s.id);
      if (open.length && isDesktop()) {
        // v77: the hub shows them as tiles; reorder in the sidebar's switcher.
        rows.push(`<div class="list-head open-head">Open · ${open.length} of ${MAX_TABS}</div>`);
        rows.push(`<div class="tile-grid">${gridOrder().filter((t) => openIds.has(t.key)).map(openTileHtml).join('')}</div>`);
      } else if (open.length) {
        // v73: cards, not rows — open chats are live and look it. Drag to
        // reorder (shared tab order), × to close back into the history.
        rows.push(`<div class="list-head open-head">Open · ${open.length} of ${MAX_TABS}</div>`);
        rows.push(`<div class="open-list">${open.map((s) => sessionRowHtml(s, live.get(s.id), { open: true })).join('')}</div>`);
      }
    }
    // v95: Pinned keeps the order you drag it into; new pins land on top.
    const pinned = applyOrder(uiOrders.pinned, visible.filter((s) => s.pinned && !openIds.has(s.id)), (s) => s.id);
    const rest = visible.filter((s) => !s.pinned && !openIds.has(s.id));

    const section = (label, list) => {
      if (!list.length) return;
      rows.push(`<div class="list-head">${escapeHtml(label)}</div>`);
      for (const s of list) rows.push(sessionRowHtml(s, live.get(s.id)));
    };

    if (pinned.length && !q && !state.onlyTodos) {
      rows.push('<div class="list-head">Pinned</div>');
      rows.push(`<div class="pin-list">${pinned.map((s) => sessionRowHtml(s, live.get(s.id), { drag: pinned.length > 1 })).join('')}</div>`);
    } else {
      section('Pinned', pinned);
    }

    // v70: groups are retired (no chat used one); projects replace them.
    for (const bucket of ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older']) {
      section(bucket, rest.filter((s) => dateBucket(s.lastModified) === bucket));
    }

    el.sessionList.innerHTML = rows.length
      ? rows.join('')
      : `<div class="empty">${q || state.onlyTodos ? 'No chats match.' : state.showArchived ? 'No archived chats.' : 'No chats yet.'}</div>`;
  } catch (err) {
    el.sessionList.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

/** "reporter-daily" -> "Daily". The last hyphen-segment is consistently the
 *  meaningful part across every unit name in the registry. */
function unitLabel(unit) {
  const last = unit.split('-').pop();
  return last.charAt(0).toUpperCase() + last.slice(1);
}

/*
 * Agents (v72): one card per scheduled agent with its health, then a page per
 * agent (the project page's layer). Health comes from the server
 * (lib/agents.js agentHealth): Healthy, Overdue, Paused, Moved, No runs yet.
 * Problems first. Runs are titled by when they ran — every run of an agent
 * opens with the same prompt heading, so its first line named nothing.
 */
const HEALTH_ORDER = { overdue: 0, none: 1, ok: 2, paused: 3, moved: 4 };
const DOC_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/></svg>';

async function loadAgents() {
  try {
    state.agents = (await api('/api/agents')).agents.map(withHealth);
  } catch {
    state.agents ??= [];
  }
  return state.agents;
}

/*
 * A server older than v72 sends agents without health or run fields: the
 * client ships the moment it is copied, the server only after a restart.
 * Fill what the chat list can tell, and say a restart is needed.
 */
function withHealth(a) {
  if (a.health) return a;
  const runs = sessionCache.filter((s) => s.agent === a.name);
  return {
    ...a,
    health: { state: 'none', label: 'Restart needed', detail: 'The server needs a restart to report health.' },
    lastRun: runs[0] ? { id: runs[0].id, at: runs[0].lastModified, lastLine: runs[0].lastLine ?? null } : null,
    nextRun: null,
    runsTotal: runs.length,
    runsWeek: runs.filter((s) => Date.now() - new Date(s.lastModified).getTime() < 7 * 86400000).length,
    elsewhere: null,
  };
}

function runWhen(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-AU', {
    weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  });
}

function agentWhenLine(a, { withWhere = true } = {}) {
  const bits = [];
  bits.push(a.lastRun ? `Last ran ${relativeTime(a.lastRun.at)}${a.health.state === 'moved' ? ' here' : ''}` : 'Never run here');
  if (a.nextRun) bits.push(`next ${runWhen(a.nextRun)}`);
  else if (a.health.state === 'moved' && withWhere) bits.push(`now on ${a.elsewhere}`);
  return bits.join(' · ');
}

/** "Reporter — daily summary (07:00)" -> "Daily summary": the time shows beside it. */
function unitName(u) {
  const s = (u.description ?? u.unit).replace(/^[^—]*—\s*/, '').replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+timer$/i, '').trim() || u.unit;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

async function renderAgentsView(sessions, q) {
  // v79: from memory; refreshSessionsOnce() fetches behind and repaints on change.
  const agents = state.agents ?? await refreshAgentData();
  if (state.view !== 'agents') return;
  const shown = agents
    .filter((a) => !q || a.name.toLowerCase().includes(q))
    .sort((a, b) => (HEALTH_ORDER[a.health.state] ?? 9) - (HEALTH_ORDER[b.health.state] ?? 9) || a.name.localeCompare(b.name));
  const rows = shown.map((a) => `<div class="ag-card ${a.health.state}" data-agent="${escapeHtml(a.name)}">
      <button class="pj-open" type="button">
        <span class="pj-top"><b class="pj-name">${escapeHtml(a.name)}</b><span class="ag-chip ${a.health.state}">${escapeHtml(a.health.label)}</span></span>
        <span class="pj-where">${escapeHtml(agentWhenLine(a))}</span>
        ${a.lastRun?.lastLine ? `<span class="pj-snip">${escapeHtml(a.lastRun.lastLine)}</span>` : ''}
      </button>
    </div>`);

  // What is running right now, which the on-disk list cannot show. One line.
  const live = liveTasks ?? [];
  const busy = live.filter((x) => x.status === 'running').length;
  const liveHtml = live.length
    ? `<div class="live-now"><span class="live-dot${busy ? ' on' : ''}"></span>${live.length} other Claude session${live.length === 1 ? '' : 's'} on this server${busy ? ` · ${busy} working` : ''}</div>`
    : '';
  el.sessionList.innerHTML = (rows.length ? `<div class="tile-grid">${rows.join('')}</div>` : `<div class="empty">${q ? 'No agents match.' : 'No agents configured.'}</div>`) + liveHtml;
}

/* ---- the agent page ---- */

async function openAgentPage(name) {
  proj.open = null;
  proj.agent = name;
  closeDrawer();
  closeGrid();
  el.projPage.hidden = false;
  el.projPage.dataset.mode = 'agent';
  syncInspectorHost();
  $('ppBack').textContent = '‹ Agents';
  el.ppBody.scrollTop = 0;
  paintAgentPage();
  if (!sessionCache.length) await refreshSessions().catch(() => {});
  await loadAgents();
  if (proj.agent === name) paintAgentPage();
}

const RUNS_SHOWN = 8;

function paintAgentPage(showAll = false) {
  const a = (state.agents ?? []).find((x) => x.name === proj.agent);
  if (!a) { el.ppBody.innerHTML = `<div class="empty">${state.agents ? 'Agent not found.' : 'Loading…'}</div>`; return; }
  const runs = sessionCache.filter((s) => s.agent === a.name);
  const where = a.health.state === 'moved' ? `Scheduled agent · now on ${a.elsewhere}` : 'Scheduled agent · on this server';
  const sched = [
    ...a.units.map((u) => [unitName(u), u.schedule ? friendlySchedule(u.schedule) : 'No timer', u.enabled]),
    ...(a.listener ? [['Telegram listener', 'Always running when on', a.listener.enabled]] : []),
  ];
  const runRows = (showAll ? runs : runs.slice(0, RUNS_SHOWN)).map((s) => `<button class="ag-run" type="button" data-open="${escapeHtml(s.id)}">
      <b>${escapeHtml(runWhen(s.lastModified))}</b>
      ${s.lastLine ? `<span>${escapeHtml(s.lastLine)}</span>` : s.lastLine === null ? '<span class="muted">No reply recorded.</span>' : ''}
    </button>`).join('');
  const gp = state.status?.generatedPrefix ?? '';
  const prompt = (p) => { const f = p.split('/').pop(); return (gp && f.startsWith(gp) ? f.slice(gp.length) : f).replace(/\.md$/, '').replace(/-/g, ' '); };

  el.ppBody.innerHTML = `<div class="pp-doc">
      <div class="pp-crumb"><span>${escapeHtml(where)}</span></div>
      <h1 class="pp-name">${escapeHtml(a.name)}</h1>
      <div class="ag-health ${a.health.state}">
        <span class="ag-chip ${a.health.state}">${escapeHtml(a.health.label)}</span>
        <span>${escapeHtml(a.health.detail)} ${escapeHtml(agentWhenLine(a, { withWhere: false }))}.</span>
      </div>
      <div class="pp-label">Recent runs${runs.length ? ` · ${runs.length}` : ''}</div>
      ${runRows || '<div class="pp-none">No runs recorded on this server.</div>'}
      ${!showAll && runs.length > RUNS_SHOWN ? `<button class="pp-link" type="button" data-ag="all">Show all ${runs.length} runs</button>` : ''}
    </div>
    <aside class="pp-aside">
      <div class="pp-label">Schedule</div>
      ${sched.map(([what, when, on]) => `<div class="ag-sched${on ? '' : ' off'}"><span><b>${escapeHtml(what)}</b><small>${escapeHtml(when)}</small></span><i>${on ? 'On' : 'Off'}</i></div>`).join('')
        || '<div class="pp-none">No schedule.</div>'}
      <div class="pp-label">Activity</div>
      <div class="pp-kv"><span>Runs in the last 7 days</span><b>${a.runsWeek}</b></div>
      <div class="pp-kv"><span>Runs recorded here</span><b>${a.runsTotal}</b></div>
      ${runs.length ? `<div class="pp-kv"><span>First run here</span><b>${escapeHtml(runWhen(runs.at(-1).lastModified))}</b></div>` : ''}
      <div class="pp-label">Prompts</div>
      ${a.prompts.map((p) => `<button class="ag-prompt" type="button" data-path="${escapeHtml(p)}">${DOC_ICON}<span>${escapeHtml(prompt(p))}<small>${escapeHtml(p)}</small></span></button>`).join('')
        || '<div class="pp-none">None listed.</div>'}
    </aside>`;
}

async function setMeta(id, patch) {
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}/meta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    refreshSessions();
  } catch (err) {
    showError(err.message);
  }
}

/** Per-chat actions, kept behind one control rather than a row of icons. */
function openRowMenu(row) {
  const id = row.dataset.id;
  if (!id) return;
  const existing = row.parentElement.querySelector('.row-actions');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.className = 'row-actions';
  menu.innerHTML = `
    <button type="button" data-act="rename">Rename</button>
    <button type="button" data-act="pin">Pin / unpin</button>
    ${projectsOn() ? '<button type="button" data-act="project">Project…</button>' : ''}
    <button type="button" data-act="archive">${state.showArchived ? 'Unarchive' : 'Archive'}</button>
    <button type="button" data-act="export">Export to workspace</button>`;
  row.after(menu);

  menu.addEventListener('click', async (e) => {
    const act = e.target.closest('button')?.dataset.act;
    if (!act) return;
    menu.remove();
    if (act === 'rename') { startRename(row); return; }
    if (act === 'pin') {
      const wasPinned = row.querySelector('.pin');
      return setMeta(id, { pinned: !wasPinned });
    }
    if (act === 'archive') return setMeta(id, { archived: !state.showArchived });
    if (act === 'project') return openProjectPicker(id);
    if (act === 'export') return exportChat(id);
  });
}

/**
 * Write a conversation into the workspace upload folder as markdown, so a throwaway chat
 * becomes a linkable note. Reuses the upload endpoint rather than adding a
 * write path of its own.
 */
async function exportChat(id) {
  try {
    const session = await api(`/api/sessions/${encodeURIComponent(id)}`);
    const lines = [`# ${session.title}`, '', `Session: \`${id}\``, ''];
    for (const m of session.messages) {
      // Injected text is not a turn by either party. A skill gets one line;
      // its body is a file already on disk.
      if (m.role === 'note') {
        if (m.kind === 'skill') lines.push(`*Skill loaded: ${m.name}*`, '');
        continue;
      }
      lines.push(m.role === 'user' ? '## You' : '## Claude', '');
      if (m.tools?.length) {
        lines.push(...m.tools.map((t) => `- \`${t.name}\`${t.input ? ` — ${t.input}` : ''}`), '');
      }
      if (m.text) lines.push(m.text, '');
    }
    const safe = session.title.replace(/[^A-Za-z0-9 ._-]/g, '_').slice(0, 60).trim() || 'chat';
    const saved = await api('/api/upload', {
      method: 'POST',
      headers: {
        'X-Filename': encodeURIComponent(`${state.status?.generatedPrefix ?? ''}chat-${safe}.md`),
        'Content-Type': 'application/octet-stream',
      },
      body: new Blob([lines.join('\n')], { type: 'text/markdown' }),
    });
    showError(`Exported to ${saved.path}`, 'ok');
    setTimeout(() => showError(''), 4000);
  } catch (err) {
    showError(`Export failed: ${err.message}`);
  }
}

/* ---------------- ui plumbing ---------------- */

function openDrawer() {
  el.drawer.classList.add('open');
  if (!isDesktop()) el.scrim.classList.add('open');
  refreshSessions();
}
function closeDrawer() {
  // v93: every navigation comes through here. Dropping the backdrop alone left
  // an open dialog stranded on screen with nothing to tap to close it.
  closeSheet();
  if (isDesktop()) return;   // docked: the list stays as a column
  el.drawer.classList.remove('open');
}
function openSheet() {
  applyViewport();
  updateInfoPanel();
  updateUsagePanel();
  refreshUsage();          // aggregated from transcripts; async, repaints when ready
  updateSessionPanel();
  showSettingsPage('main');
  el.sheet.classList.add('open');
  el.scrim.classList.add('open');
}

/*
 * Settings is one sheet with pages, not stacked sheets: Notifications and
 * Developer slide in over the main list and Back returns to it. Developer holds
 * everything that only matters when working on the app itself.
 */
const SETTINGS_TITLES = { main: 'Settings', notify: 'Notifications', dev: 'Developer' };

function showSettingsPage(page) {
  for (const p of el.sheet.querySelectorAll('.set-page')) p.hidden = p.dataset.page !== page;
  if (page === 'dev') { updateInfoPanel(); paintTabLog(); }
  $('setTitle').textContent = SETTINGS_TITLES[page] ?? 'Settings';
  $('setBack').hidden = page === 'main';
  el.sheet.scrollTop = 0;
}
function closeSheet() {
  el.sheet.classList.remove('open');
  el.filesSheet.classList.remove('open');
  el.pickSheet.classList.remove('open');
  el.contSheet.classList.remove('open');
  $('projDialog').classList.remove('open');
  setPpPop(false);
  // Docked on desktop: the inspector is a column, not a sheet to dismiss.
  if (!isDesktop() || document.body.classList.contains('insp-off')) el.todoSheet.classList.remove('open');
  el.scrim.classList.remove('open');
}

/** Dock or undock the list and inspector when the window crosses 1024px. */
function applyDocking() {
  placeList();
  if (!isDesktop()) closeHub();
  if (isDesktop()) {
    el.drawer.classList.add('open');
    if (!document.body.classList.contains('insp-off')) openTodoSheet();
    if (!el.sheet.classList.contains('open') && !el.filesSheet.classList.contains('open')
        && !el.pickSheet.classList.contains('open')) el.scrim.classList.remove('open');
    closeGrid();
    refreshSessions();
  } else {
    el.drawer.classList.remove('open');
    el.todoSheet.classList.remove('open');
    el.scrim.classList.remove('open');
  }
}
DESKTOP_MQ.addEventListener('change', applyDocking);

function autoGrow() {
  if (el.input.isEditor) return;   // the editor sizes itself
  el.input.style.height = 'auto';
  el.input.style.height = `${Math.min(el.input.scrollHeight, window.innerHeight * 0.34)}px`;
}

function updateSendEnabled() {
  const c = active();
  if (c?.streaming) { el.sendBtn.disabled = false; return; }
  const hasAttachments = c?.attachments.some((a) => a.status === 'ok') || hasTodoAttachment(c);
  el.sendBtn.disabled = !el.input.value.trim() && !hasAttachments;
}

function row(label, value) {
  return `<div><span>${escapeHtml(label)}</span><span>${escapeHtml(String(value))}</span></div>`;
}

function updateInfoPanel() {
  const rows = [];
  const info = state.initInfo;
  if (info) {
    const mcp = info.mcp_servers ?? [];
    const connected = mcp.filter((m) => m.status === 'connected').length;
    rows.push(row('Working directory', info.cwd ?? '—'));
    rows.push(row('Model', info.model ?? '—'));
    rows.push(row('MCP servers', `${connected}/${mcp.length} connected`));
  } else if (state.status) {
    rows.push(row('Working directory', state.status.workspaceDir));
    rows.push(row('Signed in as', state.status.identity?.login ?? '—'));
  }

  rows.push(row('Client build', BUILD));
  rows.push(row('Message box', editorMod ? 'Live preview' : `Plain text box — editor failed to load (${editorError?.message ?? 'unknown'}). Reopen the app.`));
  if (state.status?.assetBuild) rows.push(row('Server assets', state.status.assetBuild));
  rows.push(row('Live sync', syncLive() ? 'connected' : 'not connected — checking every 30 s'));
  rows.push(row('App shell', navigator.serviceWorker?.controller ? 'from this device (cache-first)' : 'from the network'));
  rows.push(row('Storage kept', storagePersisted === null ? 'not asked yet' : storagePersisted ? 'yes' : 'no — the browser may clear it'));

  const v = state.viewport;
  if (v) {
    rows.push(row('Viewport', `${v.innerHeight} inner / ${v.vvHeight} visual / ${v.layoutHeight} layout`));
    rows.push(row('Screen', `${window.screen.height} × ${window.screen.width}`));
    rows.push(row('Safe area · offset', `${v.safeAreaBottom}px · ${v.vvOffsetTop}px`));
    rows.push(row('Keyboard · app bottom', `${v.keyboard}px · ${v.appBottom}px`));
    rows.push(row('Pinned to visible area', v.shift ? `yes, ${v.shift}px down` : 'no'));
    rows.push(row('Standalone', v.standalone ? 'yes' : 'no'));
  }
  el.info.innerHTML = rows.join('');
}

/* v99: Settings → Developer → Open chats log. */
const TAB_LOG_SRC = {
  open: 'opened here', close: 'closed here', remote: 'shared list (another device, or this one before a reload)', missing: 'chat no longer exists',
  'over-cap': 'over the limit of 10', 'boot-waiting': 'launch: waiting on you',
};

function paintTabLog() {
  const log = readTabLog();
  if (!$('tabLog')) return;
  $('tabLog').innerHTML = log.length
    ? log.map((e) => row(`${e.op === 'add' ? 'Opened' : 'Closed'} · ${TAB_LOG_SRC[e.src] ?? e.src} · ${relativeTime(e.at)}`, e.title || e.id.slice(0, 8))).join('')
    : '<div>Nothing yet.</div>';
}

/**
 * Usage aggregated from our own transcripts. This is not the same thing as the
 * plan-limit percentages `/usage` reports: those come from Anthropic's side and
 * a run only ever sees the coarse `rate_limit_event`, which carries a status
 * and a reset time but no percentage.
 */
async function refreshUsage() {
  try {
    const { totals } = await api('/api/usage');
    state.usageTotals = totals;
  } catch {
    state.usageTotals = null;
  }
  updateUsagePanel();
}

function usageRow(label, t) {
  if (!t?.requests) return row(label, '—');
  return row(label, `${t.requests} req · ${tokens(t.input)} in · ${tokens(t.output)} out · ${tokens(t.cached)} cached`);
}

function updateUsagePanel() {
  const rows = [];

  const t = state.usageTotals;
  if (t) {
    rows.push(usageRow('Today', t.today));
    rows.push(usageRow('Last 7 days', t.week));
    rows.push(usageRow('Last 30 days', t.month));
  }

  const info = state.rateLimit;
  if (!info) {
    if (!rows.length) rows.push(row('Usage', 'no data yet — send a message'));
    el.usage.innerHTML = rows.join('');
    return;
  }
  /*
   * Plan allowance per window, as a bar. `unifiedWindows` carries it on every
   * turn.
   */
  const windows = info.unifiedWindows ?? {};
  for (const key of ['five_hour', 'seven_day']) {
    const w = windows[key];
    if (!Number.isFinite(w?.utilization)) continue;
    const pct = Math.round(w.utilization * 100);
    const resets = resetLabel(w.resetsAt);
    const tone = pct >= 90 ? ' hot' : pct >= 70 ? ' warm' : '';
    rows.push(`<div class="plan-row">
      <span>${escapeHtml(WINDOW_LABEL[key] ?? key)} limit</span>
      <span class="plan-val">${pct}%${resets ? ` · resets ${escapeHtml(resets)}` : ''}</span>
      <div class="plan-bar"><i class="${tone.trim()}" style="width:${Math.min(pct, 100)}%"></i></div>
    </div>`);
  }

  if (info.status && info.status !== 'allowed') rows.push(row('Status', info.status));
  if (info.overageStatus) {
    rows.push(row('Extra usage', info.overageStatus === 'rejected'
      ? `unavailable${info.overageDisabledReason ? ` (${info.overageDisabledReason.replace(/_/g, ' ')})` : ''}`
      : info.overageStatus));
  }
  el.usage.innerHTML = rows.join('');
}

/* ---------------- run bar: model, effort, permissions ---------------- */

/*
 * Discovered from the server, not hardcoded — the `opus` alias moved from
 * claude-opus-5 to claude-opus-5-5 mid-project without anything in the app
 * changing. `MODEL_CHOICES` is the fallback until /api/models answers, and the
 * shape each row must have.
 */
let MODEL_CHOICES = [
  { value: '', label: 'Default' },
  { value: 'fable', label: 'Fable', desc: 'Most capable — hardest reasoning and long agentic work' },
  { value: 'opus', label: 'Opus', desc: 'Very capable, quicker than Fable' },
  { value: 'sonnet', label: 'Sonnet', desc: 'Balanced capability and speed' },
  { value: 'haiku', label: 'Haiku', desc: 'Fastest. Cannot switch into auto mode mid-chat' },
];

/** Fetch the real catalogue once; the picker uses whatever has arrived. */
async function loadModelChoices() {
  try {
    const { models } = await api('/api/models');
    if (!Array.isArray(models) || !models.length) return;
    MODEL_CHOICES = [{ value: '', label: 'Default' }, ...models];
    updateRunBar();
  } catch {
    // Keep the fallback list; the picker still works.
  }
}

const EFFORT_DESC = {
  low: 'Least reasoning — quickest replies',
  medium: 'Moderate reasoning',
  high: 'More reasoning on hard problems',
  xhigh: 'Substantially more reasoning',
  max: 'Maximum reasoning — slowest',
};

const PERMISSION_DESC = {
  acceptEdits: 'File edits apply automatically. Other tools still ask.',
  auto: 'Routine work proceeds; risky calls are escalated. Claude Code’s own default.',
  bypassPermissions: 'Everything runs unprompted, including shell commands.',
  manual: 'Every tool call needs approval — which this app cannot give.',
  dontAsk: 'Anything not pre-approved is denied outright.',
  plan: 'Explores and plans without editing files.',
};

/** What a setting resolves to when left on Default, from the server. */
function resolvedDefault(kind) {
  return state.status?.defaults?.[kind] ?? null;
}

/** Human label for the value actually in force right now. */
function effectiveLabel(kind) {
  const own = convSetting(kind);
  if (kind === 'model') {
    if (own) {
      const row = MODEL_CHOICES.find((m) => m.value === own);
      return row?.version ?? row?.label ?? prettyModel(own);
    }
    // A run reports the real model; before any run, fall back to the resolver.
    const live = active()?.lastModel ?? state.initInfo?.model;
    return live ? prettyModel(live) : (resolvedDefault('model')?.resolved ?? 'Default');
  }
  if (kind === 'effort') {
    return own || (resolvedDefault('effort')?.resolved ?? 'Default');
  }
  return own || (resolvedDefault('permissionMode')?.resolved ?? state.permissionMode);
}

/** "claude-opus-5" -> "Opus 5". Mirrors the server-side helper. */
function prettyModel(id) {
  if (!id) return null;
  const m = String(id).replace(/^claude-/, '').replace(/-\d{8}$/, '');
  const parts = m.split('-');
  const family = parts.shift();
  const version = parts.join('.');
  return version ? `${family[0].toUpperCase()}${family.slice(1)} ${version}` : family;
}

function updateRunBar() {
  const set = {
    model: Boolean(convSetting('model')),
    effort: Boolean(convSetting('effort')),
    permissionMode: Boolean(convSetting('permissionMode')),
  };
  const chips = [
    [el.modelChip, 'model'],
    [el.effortChip, 'effort'],
    [el.permChip, 'permissionMode'],
  ];
  for (const [chip, kind] of chips) {
    chip.querySelector('.run-chip-v').textContent = effectiveLabel(kind);
    // Explicitly chosen reads as accent; inherited-from-default stays muted, so
    // "what did I actually pick" is visible at a glance.
    chip.classList.toggle('set', set[kind] && !(kind === 'permissionMode'
      && convSetting('permissionMode') === resolvedDefault('permissionMode')?.resolved));
    chip.classList.toggle('warn', kind === 'permissionMode'
      && convSetting('permissionMode') === 'bypassPermissions');
  }
}

function openPicker(kind) {
  const def = resolvedDefault(kind);
  let title;
  let options;

  if (kind === 'model') {
    title = 'Model';
    options = MODEL_CHOICES.map((c) => ({
      value: c.value,
      label: c.label,
      // The exact version an alias resolves to today, which is the point of the
      // list: aliases move. Absent for one never run here — shown as nothing
      // rather than guessed.
      version: c.version ?? null,
      desc: c.value ? c.desc : `Whatever Claude Code picks — currently ${def?.resolved ?? 'unknown'}`,
    }));
  } else if (kind === 'effort') {
    title = 'Effort';
    options = (state.status?.effortLevels ?? ['']).map((e) => ({
      value: e,
      label: e || 'Default',
      desc: e ? EFFORT_DESC[e] : `From ${def?.source ?? 'settings'} — currently ${def?.resolved ?? 'unknown'}`,
    }));
  } else {
    title = 'Permissions';
    options = (state.status?.permissionModes ?? []).map((m) => ({
      value: m,
      label: m,
      desc: PERMISSION_DESC[m] ?? '',
      isDefault: m === def?.resolved,
    }));
  }

  const current = convSetting(kind) ?? '';

  el.pickTitle.textContent = title;
  el.pickList.innerHTML = options.map((o) => `
    <button class="pick-item${o.value === current ? ' on' : ''}" type="button"
        data-kind="${kind}" data-value="${escapeHtml(o.value)}">
      <span class="pick-main">
        <span class="pick-label">${escapeHtml(o.label)}${
          o.version ? `<i class="pick-version">${escapeHtml(o.version)}</i>` : ''
        }${o.isDefault ? '<i class="pick-badge">default for new chats</i>' : ''}</span>
        ${o.desc ? `<span class="pick-desc">${escapeHtml(o.desc)}</span>` : ''}
      </span>
      <span class="pick-tick">${o.value === current ? '&#10003;' : ''}</span>
    </button>`).join('');

  el.pickSheet.classList.add('open');
  el.scrim.classList.add('open');
}

/* ---------------- chat task lists ---------------- */

/*
 * The human's checklist for a chat, for steering Claude — not Claude's own task
 * tracking, which is shown beneath it read-only as "Claude's plan". The server
 * owns the file (lib/todos.js); this keeps a per-conversation copy on `c.todos`
 * and saves whole lists with the version it last read, so an edit made in
 * Obsidian meanwhile comes back as a 409 and a reload rather than being lost.
 */

function todoSheetOpen() { return el.todoSheet.classList.contains('open'); }

/** The tasks this conversation currently shows: server copy, or held locally. */
function todoItemsOf(c) {
  if (!c) return [];
  if (!c.sessionId) return c.pendingTodos ?? [];
  return c.todos?.items ?? [];
}

function openTodoCount(c) {
  if (!c) return 0;
  if (!c.sessionId || !needsTodos(c)) return todoItemsOf(c).filter((t) => !t.done).length;
  return todoCounts.get(c.sessionId) ?? 0;
}

function hasTodoAttachment(c) {
  return Boolean(c?.attachTodos && todoItemsOf(c).some((t) => !t.done));
}

function updateTodoBadge() {
  const n = openTodoCount(active()) + waitingExtras(active());   // v98: + open decisions, new heads-up
  el.todoBadge.hidden = !n;
  el.todoBadge.textContent = String(n);
}

/** Counts from the chat list. A loaded copy that disagrees is stale: drop it. */
function noteTodoCounts(sessions, live) {
  sessionCache = sessions;
  todoCounts.clear();
  for (const s of sessions) if (s.openTodos) todoCounts.set(s.id, s.openTodos);
  // v100: and the project page's list, read through one of its chats. If that
  // chat changed (a newer part, or the last chat left), repaint and re-read.
  const was = onProjectPage() ? proj.hosts.get(proj.open)?.sessionId : undefined;
  const host = onProjectPage() ? projectHost(proj.open) : null;
  if (host && host.sessionId !== was) paintProjectSteps();
  for (const [id, c] of [...live, ...(host?.sessionId ? [[host.sessionId, host]] : [])]) {
    if (!c.todos || c.todoChain) continue;
    const s = sessions.find((x) => x.id === id);
    const extras = (s?.openDecisions ?? 0) + (s?.newNotes ?? 0);   // v98: Claude added a decision or heads-up
    if (c.todos.items.filter((t) => !t.done).length !== (todoCounts.get(id) ?? 0) || waitingExtras(c) !== extras) {
      if (c === host) reloadHost(c);
      else if (c === stepsHost() && todoSheetOpen()) loadTodos(c).then(renderTodoSheet).catch(() => {});
      else c.todosStale = true;
    }
  }
  updateTodoBadge();
}

/** Adopt the server's copy; its version is what the next save must quote. */
function setTodos(c, data) {
  c.todos = data;
  c.todosStale = false;
  c.todoVersion = data.version;
  if (c === active()) paintPlanStrip(c);
}

/**
 * Claude's own task list as a thin segmented bar under the chat title: done,
 * the one in progress, still to do. Hidden until Claude has made a list.
 */
function paintPlanStrip(c = active()) {
  const items = c?.todos?.claudePlan?.items ?? [];
  el.planStrip.hidden = !items.length;
  el.planStrip.innerHTML = items.map((it) => `<i class="${
    it.status === 'completed' ? 'done' : it.status === 'in_progress' ? 'now' : ''}"></i>`).join('');
}

/**
 * v101: a list another write has outdated is marked stale and re-read when next
 * shown, but stays on screen until that read succeeds. Dropping it (v76–v100)
 * left the pane empty whenever the re-read failed — a network blip after
 * "Got it" emptied Steps, Decisions and Heads-up although nothing was lost.
 */
function needsTodos(c) { return !c.todos || c.todosStale; }

async function loadTodos(c) {
  if (!c?.sessionId) return;
  const data = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}/todos`);
  setTodos(c, data);
  todoCounts.set(c.sessionId, data.items.filter((t) => !t.done).length);
  updateTodoBadge();
  renderTabs();
}

/**
 * Save a whole list. Optimistic: the sheet shows the change at once. Saves are
 * chained per chat so each sends the version the previous one returned; a
 * queued edit's keys are re-pointed at that fresher read (remapKeys).
 */
function saveTodos(c, items) {
  if (!c) return Promise.resolve();
  if (!c.sessionId) {
    c.pendingTodos = items.map((t) => ({ ...t, key: null }));
    afterTodoChange(c);
    return Promise.resolve();
  }
  c.todos = { ...(c.todos ?? { claudePlan: { items: [], plan: null }, location: { kind: 'app' } }), items };
  afterTodoChange(c);
  const run = async () => {
    const desired = c.todos.items;   // the latest list, if edits queued up
    try {
      const out = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}/todos`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: desired, baseVersion: c.todoVersion ?? 'none' }),
      });
      const newer = c.todos.items !== desired ? c.todos.items : null;
      setTodos(c, out);
      dropStaleCopies(out.list?.id, c);   // v100: the chat and the project page can hold the same list
      // A later edit replaced the list while this was in flight: keep it on
      // screen, with its keys re-pointed at this fresher read for its own save.
      if (newer) c.todos = { ...out, items: remapKeys(newer, out.items) };
    } catch (err) {
      if (err.status === 409) {
        showError('Tasks were changed elsewhere — reloaded.', 'warn');
        await loadTodos(c).catch(() => {});
      } else showError(err.message);
    }
    afterTodoChange(c);
  };
  const chain = (c.todoChain ?? Promise.resolve()).then(run);
  c.todoChain = chain;
  chain.finally(() => { if (c.todoChain === chain) c.todoChain = null; });
  return chain;
}

function afterTodoChange(c) {
  if (c.sessionId) todoCounts.set(c.sessionId, openTodoCount(c));
  if (c === stepsHost()) renderTodoSheet();
  if (isProjectHost(c)) paintProjectSteps();
  if (c === active()) {
    updateTodoBadge();
    paintAttachments();
    updateSendEnabled();
  }
  renderTabs();
}

/**
 * v100: after a write, other loaded copies of the same list are stale (their
 * version would 409 on the next save). The active chat re-reads at once; the
 * rest re-read when next shown.
 */
function dropStaleCopies(lid, except = null) {
  if (!lid) return;
  for (const x of [...convs.values(), ...proj.hosts.values()]) {
    if (x === except || x.todos?.list?.id !== lid || x.todoChain) continue;
    if (x === active() || x === stepsHost()) loadTodos(x).then(() => afterTodoChange(x)).catch(() => {});
    else x.todosStale = true;
  }
}

function scheduleTodoRefresh(c) {
  if (!c?.sessionId) return;
  clearTimeout(c.todoTimer);
  c.todoTimer = setTimeout(() => {
    // The active chat always reloads: its plan strip is on screen.
    if (c === active()) loadTodos(c).then(() => { if (todoSheetOpen()) renderTodoSheet(); updateTodoBadge(); }).catch(() => {});
    else if (!c.todoChain) c.todosStale = true;   // reload when next shown
    // v100: Claude's edit shows on the project page too, if that's on screen.
    if (onProjectPage()) reloadHost(projectHost(proj.open));
    scheduleInbox();   // v98: a decision Claude just added belongs in the Inbox
  }, 1200);
}

/*
 * v68: the chat's sheet is an inspector. Tasks (Steps) and Plan are the old
 * task sheet split in two; Activity lists the latest turn's steps and anything
 * running in the background. The last pane used is remembered. (v80: the
 * Context pane became the header's context popover, `setCtxPop`.)
 */
const inspector = { pane: 'tasks', chatPane: 'tasks', projPane: 'tasks' };

function inspectorOpen(pane) {
  return todoSheetOpen() && (!pane || inspector.pane === pane);
}

/*
 * v100: whose Steps the inspector shows. On the project page it's the
 * project's list (the wide-screen column, or the sheet on a phone), with a
 * Project pane in place of Activity and Plan; everywhere else, the active
 * chat's. Every Steps path reads `stepsHost()`; chat-only things (Activity,
 * Plan, the [Steps: …] line, Tell Claude now) stay on `active()`.
 */
function onProjectPage() {
  return Boolean(proj.open) && !el.projPage.hidden && el.projPage.dataset.mode === 'project';
}
function stepsHost() { return onProjectPage() ? projectHost(proj.open) : active(); }
function isProjectHost(c) { return Boolean(c?.projectHost); }
const HOST_PANES = { chat: ['tasks', 'activity', 'plan'], project: ['tasks', 'project'] };

/**
 * A project's list as a chat-shaped object, so loadTodos / saveTodos /
 * listAction work on it unchanged. Read and written through the project's
 * newest chat: every member chat resolves to the same list (`listIdFor`).
 */
function projectHost(id) {
  let h = proj.hosts.get(id);
  if (!h) {
    h = { key: `project:${id}`, projectHost: id, sessionId: null, todos: null, todoVersion: null, todoChain: null };
    proj.hosts.set(id, h);
  }
  const via = projectChats(id).all.reduce((a, b) => (!a || new Date(b.lastModified) > new Date(a.lastModified) ? b : a), null);
  const sid = via?.id ?? null;
  if (h.sessionId !== sid && !h.todoChain) { h.sessionId = sid; h.todos = null; }
  return h;
}

/** Re-read a project's list, then repaint wherever it shows. */
function reloadHost(h) {
  if (!h?.sessionId || h.todoChain) return Promise.resolve();
  if (h.loading) return h.loading;
  h.loading = loadTodos(h).then(() => {
    if (h === stepsHost()) renderTodoSheet();
    paintProjectSteps();
  }).catch(() => {}).finally(() => { h.loading = null; });
  return h.loading;
}

/** Switch the inspector between the chat and the project page, keeping each side's last pane. */
function syncInspectorHost() {
  const kind = onProjectPage() ? 'project' : 'chat';
  const was = el.todoSheet.dataset.host || 'chat';
  el.todoSheet.dataset.host = kind;
  el.todoSheet.setAttribute('aria-label', kind === 'project' ? 'This project' : 'This chat');
  document.body.classList.toggle('pp-insp', kind === 'project');
  for (const b of $('itabs').querySelectorAll('button')) b.hidden = !HOST_PANES[kind].includes(b.dataset.pane);
  if (was === kind) return;
  const pane = kind === 'project' ? inspector.projPane : inspector.chatPane;
  if (todoSheetOpen()) openTodoSheet(pane); else showPane(pane);
}

function showPane(pane) {
  const kind = el.todoSheet.dataset.host || 'chat';
  if (!HOST_PANES[kind].includes(pane)) pane = 'tasks';
  inspector.pane = pane;
  if (kind === 'project') inspector.projPane = pane; else inspector.chatPane = pane;
  for (const b of $('itabs').querySelectorAll('button')) {
    const on = b.dataset.pane === pane;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  for (const s of el.todoSheet.querySelectorAll('.ipane')) s.hidden = s.dataset.pane !== pane;
  if (pane === 'activity') renderActivityPane();
}

$('itabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pane]');
  if (b) showPane(b.dataset.pane);
});

/** The latest turn's steps, oldest first, with subagent steps indented. */
function renderActivityPane() {
  const c = active();
  paintBgBanner(c);
  const box = $('iaSteps');
  if (!c?.messages.length) { box.innerHTML = ''; return; }
  let s = c.messages.length - 1;
  while (s > 0 && !isTurnStart(c.messages[s])) s -= 1;
  const rows = [];
  for (let i = s + 1; i < c.messages.length; i += 1) {
    const m = c.messages[i];
    if (m?.role !== 'assistant') continue;
    // The Task/Agent call itself is shown as its agent row below.
    for (const tl of m.tools ?? []) if (toolKind(tl.name) !== 'agent') rows.push({ name: tl.name, detail: tl.input ?? '' });
    for (const ag of m.agents ?? []) {
      rows.push({ name: `Agent · ${ag.type}`, detail: ag.description || ag.status || '' });
      for (const tl of ag.tools ?? []) rows.push({ name: tl.name, detail: tl.input ?? '', sub: true });
    }
  }
  const live = Boolean(c.streaming);
  // Newest first: the step in progress is what you opened this to see.
  box.innerHTML = rows.slice(-60).reverse().map((r, i) => `<div class="ia-step${r.sub ? ' sub' : ''}${
    live && i === 0 ? ' now' : ''}"><span class="d"></span><div>${escapeHtml(r.name)}${
    r.detail ? `<small>${escapeHtml(oneLine(String(r.detail)))}</small>` : ''}</div></div>`).join('');
}

function renderContextPane() {
  const c = active();
  const u = c?.context;
  const pct = contextPct();
  const meter = $('icMeter');
  meter.style.width = `${Math.min(100, pct ?? 0)}%`;
  meter.className = pct >= CONTEXT_HOT ? 'hot' : pct >= CONTEXT_WARN ? 'warn' : '';
  $('icFigs').textContent = u?.window
    ? `${tokens(u.used)} of ${tokens(u.window)} tokens · ${pct}%`
    : 'No context figure yet — it appears after the first reply.';
  const started = Boolean(c?.sessionId);
  $('icContinue').disabled = !started;
  // A project chat continues as the next part of its chain — the project page's name for it.
  $('icContinueLabel').textContent = c?.projectId && !c.side ? 'New chat in chain' : 'Continue in a new chat';
  $('icSave').disabled = !started;
  $('forkBtn').disabled = !started;
}

async function openTodoSheet(pane = inspector.pane) {
  const c = stepsHost();
  showPane(pane);
  todoUi.selecting = false;
  todoUi.selected.clear();
  todoUi.editing = null;
  todoUi.showDone = false;
  todoUi.showDecided = false;
  todoUi.showSeen = false;
  el.todoSheet.classList.add('open');
  if (!isDesktop()) el.scrim.classList.add('open');
  renderTodoSheet();
  scrollToNextStep();
  if (c?.sessionId) {
    try {
      await loadTodos(c);
    } catch (err) {
      showError(err.message);
    }
    if (c === stepsHost()) { renderTodoSheet(); scrollToNextStep(); }
    if (isProjectHost(c)) paintProjectSteps();
  }
}

/** v86: on opening Steps, bring the first open step to the top of the sheet. */
function scrollToNextStep() {
  if (inspector.pane !== 'tasks') return;
  // v98: an open decision comes first — it's what Claude is waiting on.
  // v100: then a new heads-up (they sit above Steps now), then the next step;
  // only what the filter and folded sections leave on screen.
  const shown = (x) => (x && x.offsetParent ? x : null);
  const target = (shown(document.querySelector('#decList .dec-card:not(.done)')) ? $('decBlock') : null)
    ?? (shown(document.querySelector('#noteList .note-row:not(.seen)')) ? $('noteBlock') : null)
    ?? shown(el.todoList.querySelector('.steps-fold')) ?? shown(el.todoList.querySelector('.step-row.next'));
  if (!target) { if (stepsView.filter !== 'all') el.todoSheet.scrollTop = 0; return; }
  const box = el.todoSheet.getBoundingClientRect();
  el.todoSheet.scrollTop += target.getBoundingClientRect().top - box.top - 48;
}

/**
 * v86: how many steps at the top are done — folded into one "completed" row
 * while there are at least two of them (a long done list buried the next
 * step). Done steps after the first open one stay in place, so they're seen.
 */
function doneRunLength(items) {
  const n = items.findIndex((t) => !t.done);
  const run = n === -1 ? items.length : n;
  return run >= 2 ? run : 0;
}

function stepsFoldHtml(run, total) {
  const label = run === total ? `All ${run} steps done` : `${run} completed step${run === 1 ? '' : 's'}`;
  return `<button class="steps-fold${todoUi.showDone ? ' open' : ''}" type="button" aria-expanded="${todoUi.showDone}">
    <span class="steps-fold-mark" aria-hidden="true">&#10003;</span><span>${label}</span>
    <span class="steps-fold-act">${todoUi.showDone ? 'Hide' : 'Show'}</span></button>`;
}

/** Whose list this is: the project's, inherited, or this chat's own. */
function stepsScopeHtml(c) {
  const list = c?.todos?.list;
  if (!list) return '';
  const others = Math.max(0, (list.shared ?? 1) - 1);
  if (list.kind === 'project') {
    return `<span>Shared by the <b>${escapeHtml(shortName(projectName(list.project)))}</b> project${
      others ? ` · ${others + 1} chats` : ''}</span>`;
  }
  if (list.kind === 'inherited') return `<span>Shared with the chat this one came from${others ? ` · ${others + 1} chats` : ''}</span>`;
  return others ? `<span>Shared with ${others} other chat${others === 1 ? '' : 's'} made from this one</span>` : '';
}

function stepRowHtml(t, i, isNext) {
  const tag = t.changed && !t.done
    ? `<button class="step-tag" type="button" data-i="${i}" title="Tap to dismiss">${t.changed === 'new' ? 'New' : 'Changed'}</button>` : '';
  const by = t.done && t.by === 'claude' ? '<span class="step-by">by Claude</span>' : '';
  // Done steps fold their details away (tap the title); the rest show them.
  // v80: no marker while folded — on its own it wrapped to a stray line.
  const showBody = t.body && (!t.done || todoUi.open.has(t.id ?? i));
  return `<div class="todo-row step-row${t.done ? ' done' : ''}${isNext ? ' next' : ''}" data-i="${i}" style="--depth:${t.depth ?? 0}">
    <span class="todo-grip" data-i="${i}" aria-hidden="true">⋮⋮</span>
    <button class="todo-check${t.done ? ' on' : ''}" type="button" data-i="${i}" aria-label="${t.done ? 'Mark not done' : 'Mark done'}">${t.done ? '&#10003;' : ''}</button>
    <div class="step-main">
      <div class="step-head"><span class="step-num">${i + 1}</span><span class="todo-text step-title" data-i="${i}">${escapeHtml(t.text)}${
        t.done && showBody ? ' <span class="step-more" aria-hidden="true">▾</span>' : ''}</span>${tag}${by}</div>
      ${showBody ? `<div class="step-body body">${renderMarkdown(t.body)}</div>` : ''}
    </div>
    <button class="todo-send" type="button" data-i="${i}" aria-label="Put in the message box">↗</button>
    <button class="step-edit" type="button" data-i="${i}" aria-label="Edit step">✎</button>
    <button class="todo-del" type="button" data-i="${i}" aria-label="Delete step">×</button>
  </div>`;
}

function stepEditorHtml(t, i) {
  return `<div class="todo-row step-row editing" data-i="${i}">
    <div class="step-editor">
      <input class="todo-edit" data-i="${i}" value="${escapeHtml(t.text)}" placeholder="Step" enterkeyhint="next">
      <textarea class="step-body-input" data-i="${i}" rows="6" placeholder="Details — Markdown; put commands in a code block">${escapeHtml(t.body ?? '')}</textarea>
      <div class="btn-row">
        <button class="mini-btn" type="button" data-step-act="save" data-i="${i}">Save</button>
        <button class="mini-btn" type="button" data-step-act="cancel" data-i="${i}">Cancel</button>
      </div>
    </div>
  </div>`;
}

/**
 * The "[Steps: …]" line sent (not shown) with a message: what the user ticked or
 * unticked since Claude last heard, and the next step. Nothing when nothing
 * changed; a summary the first time this device sends in this chat.
 */
function stepsStatusLine(c) {
  const items = c?.todos?.items ?? [];
  const prev = c.stepsSent;
  c.stepsSent = new Map(items.filter((t) => t.id).map((t) => [t.id, t.done]));
  const parts = [stepsPart(items, prev)];
  // v98: decisions answered since Claude last heard (marked on the server, so an
  // answer given in the Inbox or on another device still arrives), and how many wait.
  const decs = decisionsOf(c);
  const told = decs.filter((d) => d.decided && d.unheard);
  c.decReported = told.length && c.todos?.list?.id ? { lid: c.todos.list.id, ids: told.map((d) => d.id) } : null;
  if (told.length) {
    parts.push(`Decided: ${told.map((d) => `"${oneLine(d.question).slice(0, 80)}" → "${oneLine(d.answer).slice(0, 200)}"${
      d.note ? ` (note: ${oneLine(d.note).slice(0, 200)})` : ''}`).join('; ')}.`);
  }
  const waiting = decs.filter((d) => !d.decided).length;
  if (waiting && (!prev || told.length)) parts.push(`${waiting} decision${waiting === 1 ? '' : 's'} waiting.`);
  const body = parts.filter(Boolean).join(' ');
  return body ? `[Steps: ${body}]` : '';
}

/** The steps half of the status line: a summary the first time, then what was ticked. */
function stepsPart(items, prev) {
  if (!items.length) return '';
  const nums = (list) => list.map((t) => items.indexOf(t) + 1).join(', ');
  const next = items.findIndex((t) => !t.done);
  const nextText = next === -1 ? 'all steps are done' : `next is step ${next + 1} "${items[next].text.slice(0, 80)}"`;
  const left = items.filter((t) => !t.done).length;
  if (!prev) return `${items.length - left} of ${items.length} done; ${nextText}.`;
  const ticked = items.filter((t) => t.id && t.done && t.by !== 'claude' && prev.get(t.id) === false);
  const unticked = items.filter((t) => t.id && !t.done && prev.get(t.id) === true);
  if (!ticked.length && !unticked.length) return '';
  const parts = [ticked.length ? `you ticked ${nums(ticked)}` : null, unticked.length ? `you unticked ${nums(unticked)}` : null];
  return `${parts.filter(Boolean).join('; ')}; ${nextText}. ${left} left.`;
}

function renderTodoSheet() {
  if (!todoSheetOpen()) return;
  const c = stepsHost();
  const items = todoItemsOf(c);
  const started = Boolean(c?.sessionId);
  const project = isProjectHost(c);
  if (project) renderProjectPane();

  renderDecisionsAndNotes(c);   // v98
  paintStepsFilter(c);          // v100

  // ----- steps (v76): numbered, bodies as Markdown, the next one highlighted
  const next = items.findIndex((t) => !t.done);
  const done = items.filter((t) => t.done).length;
  $('stepsProgress').textContent = items.length ? `${done} of ${items.length} done` : '';
  $('stepsScope').innerHTML = stepsScopeHtml(c);
  const run = doneRunLength(items);
  el.todoList.innerHTML = items.length
    ? (run ? stepsFoldHtml(run, items.length) : '') + items.map((t, i) => (todoUi.editing === i ? stepEditorHtml(t, i)
      : i < run && !todoUi.showDone ? '' : stepRowHtml(t, i, i === next))).join('')
    : `<div class="todo-empty">${project && !started
      ? 'No chats in this project yet. Start the chain and its Steps list is shared from here.'
      : started
        ? 'No steps yet. When Claude gives you something to run, it lands here; you can add your own too.'
        : 'Steps you add now are saved when the chat starts.'}</div>`;
  $('todoAdd').hidden = project && !started;   // nowhere to save it yet
  if (todoUi.editing !== null) {
    const input = el.todoList.querySelector('.todo-edit');
    if (input && !el.todoList.contains(document.activeElement)) { input.focus(); input.select(); }
  }

  // ----- Claude's plan (read-only)
  const plan = c?.todos?.claudePlan ?? { items: [], plan: null };
  const prog = planProgress(plan.items);
  $('planProgress').textContent = prog.total ? `${prog.done} of ${prog.total} done` : '';
  $('planList').innerHTML = plan.items.length
    ? plan.items.map((t) => `<div class="plan-row ${t.status}">
        <span class="plan-mark" aria-hidden="true">${t.status === 'completed' ? '&#10003;' : t.status === 'in_progress' ? '●' : '○'}</span>
        <span>${escapeHtml(t.status === 'in_progress' && t.activeForm ? t.activeForm : t.subject)}</span>
      </div>`).join('')
    : `<div class="todo-empty">${started ? 'Claude hasn\'t made a task list in this chat.' : 'Starts with the first message.'}</div>`;
  $('planDetails').hidden = !plan.plan;
  if (plan.plan) $('planBody').innerHTML = renderMarkdown(plan.plan);

  // ----- where the file lives
  const loc = c?.todos?.location;
  const missing = Boolean(loc?.missing);
  $('todoMissing').hidden = !missing;
  if (missing) $('todoMissingText').textContent = `The task file isn't at ${loc.path} any more — moved or renamed in the workspace?`;
  const where = $('todoWhere');
  const locBtn = $('todoLocBtn');
  const shared = c?.todos?.list && c.todos.list.kind !== 'own';
  locBtn.hidden = !started || shared;
  if (project && !started) where.textContent = '';
  else if (!started) where.textContent = 'Saved once the chat starts.';
  else if (shared) where.textContent = 'Shared list, kept in app storage.';
  else if (loc?.kind === 'workspace') {
    where.innerHTML = `Saved in the workspace: <code>${escapeHtml(loc.path)}</code>`;
    locBtn.textContent = 'Move back to app storage';
  } else {
    where.textContent = 'Kept in app storage, outside the workspace.';
    locBtn.textContent = 'Save steps to…';
  }
}

/* ---------------- v98: Decisions and Heads-up ---------------- */

/*
 * Beside Steps, in the same file and shared the same way: Decisions (choices
 * only the user can make; Claude keeps working while they wait) and Heads-up
 * (things to know, nothing to do). The user acts on one item at a time through
 * POST /api/lists/:lid/{decisions|notes}/:id, so his answer can't clash with
 * Claude's edits. Open decisions also show in the Inbox. CLAUDE.md § Steps.
 */
const NOTE_KIND_LABEL = { unverified: 'Unverified', risk: 'Risk', 'side-effect': 'Side effect', limit: 'Limit' };

function decisionsOf(c) { return c?.todos?.decisions ?? []; }
function notesOf(c) { return c?.todos?.notes ?? []; }

/** Open decisions + unseen heads-up: the loaded copy, else the chat list's counts. */
function waitingExtras(c) {
  if (!c?.sessionId) return 0;
  if (!needsTodos(c)) return decisionsOf(c).filter((d) => !d.decided).length + notesOf(c).filter((n) => !n.seen).length;
  const s = sessionCache.find((x) => x.id === c.sessionId);
  return (s?.openDecisions ?? 0) + (s?.newNotes ?? 0);
}

function foldHtml(fold, label, open) {
  return `<button class="steps-fold${open ? ' open' : ''}" type="button" data-fold="${fold}" aria-expanded="${open}">
    <span class="steps-fold-mark" aria-hidden="true">&#10003;</span><span>${label}</span>
    <span class="steps-fold-act">${open ? 'Hide' : 'Show'}</span></button>`;
}

/** A decision as a question card (same look as Claude's question cards). `tell`: offer "Tell Claude now". */
function decisionCardHtml(d, lid, { tell = false, kicker = true } = {}) {
  const attrs = `data-lid="${escapeHtml(lid)}" data-did="${escapeHtml(d.id)}"`;
  const head = `${kicker ? `<div class="perm-kicker">Decision${d.changed && !d.decided ? ' · new' : ''}</div>` : ''}
    <div class="perm-head">${escapeHtml(d.question)}</div>`;
  if (d.decided) {
    return `<div class="perm-card dec-card done" ${attrs}>${head}
      <div class="perm-done multiline">${escapeHtml(`You chose: ${d.answer}${d.note ? `\nNote: ${d.note}` : ''}`)}</div>
      <div class="dec-actions">${tell && d.unheard ? '<button class="mini-btn" type="button" data-dec-act="tell">Tell Claude now</button>' : ''}
        <button class="mini-btn" type="button" data-dec-act="reopen">Reopen</button></div></div>`;
  }
  const ctx = d.context ? `<div class="dec-context body">${renderMarkdown(d.context)}</div>` : '';
  const blocks = d.blocks ? `<div class="dec-blocks">Waiting on this: ${escapeHtml(d.blocks)}</div>` : '';
  const opts = d.options.map((o) => `<button class="perm-opt${o.recommended ? ' rec' : ''}" type="button"
      data-dec-act="pick" data-answer="${escapeHtml(o.label)}">
      <b>${escapeHtml(o.label)}${o.recommended ? ' <i class="dec-rec">Recommended</i>' : ''}</b>${
      o.description ? `<span>${escapeHtml(o.description)}</span>` : ''}</button>`).join('');
  const own = todoUi.decOwn.has(d.id)
    ? `<div class="dec-own"><textarea class="perm-feedback dec-own-input" rows="3" placeholder="Your answer">${
      escapeHtml(todoUi.decOwn.get(d.id))}</textarea>
      <div class="perm-actions"><button class="perm-btn allow" type="button" data-dec-act="own-send">Send answer</button>
      <button class="perm-btn" type="button" data-dec-act="own-cancel">Cancel</button></div></div>`
    : '<button class="perm-btn own" type="button" data-dec-act="own">Let me answer in my own words</button>';
  return `<div class="perm-card question dec-card" ${attrs}>${head}${ctx}${blocks}<div class="perm-opts">${opts}</div>${own}</div>`;
}

function noteRowHtml(n, lid) {
  const open = todoUi.noteOpen.has(n.id);
  return `<div class="note-row${n.seen ? ' seen' : ''}" data-lid="${escapeHtml(lid)}" data-nid="${escapeHtml(n.id)}">
    <span class="note-kind k-${escapeHtml(n.kind)}">${escapeHtml(NOTE_KIND_LABEL[n.kind] ?? n.kind)}</span>
    <div class="note-main">
      <button class="note-title" type="button" data-note-act="toggle"${n.detail ? ` aria-expanded="${open}"` : ''}>${escapeHtml(n.title)}${
        n.detail ? ` <span class="step-more" aria-hidden="true">${open ? '▴' : '▾'}</span>` : ''}</button>
      ${open && n.detail ? `<div class="step-body body">${renderMarkdown(n.detail)}</div>` : ''}
    </div>
    ${n.seen ? '' : '<button class="mini-btn note-ack" type="button" data-note-act="ack">Got it</button>'}
  </div>`;
}

function renderDecisionsAndNotes(c) {
  const lid = c?.todos?.list?.id ?? '';
  const decs = decisionsOf(c);
  const open = decs.filter((d) => !d.decided);
  const done = decs.filter((d) => d.decided);
  // Tell Claude now sends to a chat: not offered on the project page.
  const tell = !isProjectHost(c);
  $('decProgress').textContent = open.length ? `${open.length} waiting` : decs.length ? 'all decided' : '';
  // Typing an answer in your own words: don't redraw under the caret.
  if (!$('decList').querySelector('.dec-own-input:focus')) $('decList').innerHTML = open.map((d) => decisionCardHtml(d, lid)).join('')
    + (done.length ? foldHtml('decided', `${done.length} decided`, todoUi.showDecided)
      + (todoUi.showDecided ? done.map((d) => decisionCardHtml(d, lid, { tell })).join('') : '') : '')
    + (decs.length ? '' : '<div class="todo-empty">No decisions. When Claude needs you to choose, it asks here.</div>');

  const notes = notesOf(c);
  const fresh = notes.filter((n) => !n.seen);
  const seen = notes.filter((n) => n.seen);
  $('noteProgress').textContent = fresh.length ? `${fresh.length} new` : notes.length ? 'all seen' : '';
  $('noteList').innerHTML = fresh.map((n) => noteRowHtml(n, lid)).join('')
    + (seen.length ? foldHtml('seen', `${seen.length} seen`, todoUi.showSeen)
      + (todoUi.showSeen ? seen.map((n) => noteRowHtml(n, lid)).join('') : '') : '')
    + (notes.length ? '' : '<div class="todo-empty">Nothing to know right now. Risks, side effects and unchecked assumptions land here.</div>');
}

/* ---------------- v100: filter by type, collapsible sections ---------------- */

/*
 * Heads-up got buried under a long Steps list, and the three types ran
 * together. A bar at the top shows each type with what's waiting (filled when
 * something is new — the server's own marks, so every device agrees) and
 * filters to it; in All, sections run Decisions → Heads-up → Steps and each
 * folds from its header. Both remembered per device.
 */
/** Per type: how many need you, and whether any of those are new. */
function stepsTally(c) {
  const decs = decisionsOf(c).filter((d) => !d.decided);
  const notes = notesOf(c).filter((n) => !n.seen);
  const steps = todoItemsOf(c).filter((t) => !t.done);
  return {
    decisions: { n: decs.length, fresh: decs.filter((d) => d.changed).length, any: decisionsOf(c).length },
    notes: { n: notes.length, fresh: notes.length, any: notesOf(c).length },
    steps: { n: steps.length, fresh: steps.filter((t) => t.changed).length, any: todoItemsOf(c).length },
  };
}

const SECTION_LABEL = { all: ['All', 'All'], decisions: ['Decisions', 'Decide'], notes: ['Heads-up', 'Heads-up'], steps: ['Steps', 'Steps'] };

function paintStepsFilter(c) {
  const t = stepsTally(c);
  const f = stepsView.filter;
  const chip = (k) => {
    const x = t[k];
    const [label, short] = SECTION_LABEL[k];
    const title = x ? `${label}: ${x.n} ${k === 'steps' ? 'to do' : k === 'decisions' ? 'waiting' : 'new'}${
      x.fresh && k !== 'notes' ? `, ${x.fresh} new` : ''}` : label;
    return `<button class="sf-chip${f === k ? ' on' : ''}${x && !x.any ? ' quiet' : ''}" type="button" data-filter="${k}"
      aria-pressed="${f === k}" title="${escapeHtml(title)}"><span class="sf-l">${label}</span><span class="sf-s">${short}</span>${
      x?.n ? `<b class="sf-n${x.fresh ? ' fresh' : ''}">${x.n}</b>` : ''}</button>`;
  };
  $('sfBar').innerHTML = ['all', ...STEP_SECTIONS].map(chip).join('');
  el.todoSheet.dataset.filter = f;
  for (const sec of el.todoSheet.querySelectorAll('.sf-sec')) {
    const k = sec.dataset.sec;
    // All: a section with nothing in it stays out of the way (Steps keeps its Add box).
    sec.hidden = f === 'all' ? k !== 'steps' && !t[k].any : f !== k;
    const folded = f === 'all' && stepsView.collapsed.has(k);
    sec.classList.toggle('collapsed', folded);
    sec.querySelector('.sf-head').setAttribute('aria-expanded', String(!folded));
  }
}

$('sfBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  const k = b.dataset.filter;
  stepsView.filter = k === stepsView.filter ? 'all' : k;
  saveStepsView();
  renderTodoSheet();
  el.todoSheet.scrollTop = 0;
  scrollToNextStep();
});

el.todoSheet.addEventListener('click', (e) => {
  const head = e.target.closest('[data-sec-toggle]');
  if (!head || stepsView.filter !== 'all') return;
  const k = head.dataset.secToggle;
  if (stepsView.collapsed.has(k)) stepsView.collapsed.delete(k); else stepsView.collapsed.add(k);
  saveStepsView();
  renderTodoSheet();
});

/**
 * One action on one decision or heads-up. Afterwards every loaded chat on that
 * list re-reads it (the file's version moved, so a stale copy would 409 on the
 * next step save) and the Inbox refreshes.
 */
async function listAction(lid, kind, id, body, { quiet = false } = {}) {
  const c = stepsHost();
  const mine = c?.todos?.list?.id === lid ? c : null;
  if (mine?.todoChain) await mine.todoChain.catch(() => {});
  let out = null;
  try {
    out = await api(`/api/lists/${encodeURIComponent(lid)}/${kind}/${encodeURIComponent(id)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (err) {
    if (!quiet) showError(err.status === 404 ? 'That item changed meanwhile — reloaded.' : err.message);
  }
  dropStaleCopies(lid, mine);
  if (mine) {
    await loadTodos(mine).catch(() => {});
    if (mine === stepsHost()) { renderTodoSheet(); updateTodoBadge(); }
    if (isProjectHost(mine)) paintProjectSteps();
  }
  fetchInbox();
  return out;
}

/** After a send: the decisions its status line carried are now heard. */
function markDecisionsHeard(c) {
  const rep = c.decReported;
  c.decReported = null;
  if (!rep) return;
  for (const id of rep.ids) listAction(rep.lid, 'decisions', id, { heard: true }, { quiet: true });
}

/**
 * Clicks on a decision card, in the pane or the Inbox. `repaint` redraws the
 * host; `tell` sends a decided card's answer to the active chat. True if handled.
 */
async function decisionClick(e, repaint) {
  const btn = e.target.closest('[data-dec-act]');
  const card = btn?.closest('.dec-card');
  if (!card) return false;
  const { lid, did } = card.dataset;
  const act = btn.dataset.decAct;
  if (act === 'own') {
    todoUi.decOwn.set(did, '');
    repaint();
    document.querySelector(`.dec-card[data-did="${CSS.escape(did)}"] .dec-own-input`)?.focus();
  } else if (act === 'own-cancel') {
    todoUi.decOwn.delete(did);
    repaint();
  } else if (act === 'pick' || act === 'own-send') {
    const answer = act === 'pick' ? btn.dataset.answer : card.querySelector('.dec-own-input')?.value ?? '';
    if (!answer.trim()) { card.querySelector('.dec-own-input')?.focus(); return true; }
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    const out = await listAction(lid, 'decisions', did, { answer });
    if (out) todoUi.decOwn.delete(did);
    repaint();
  } else if (act === 'reopen') {
    await listAction(lid, 'decisions', did, { reopen: true });
    repaint();
  } else if (act === 'tell') {
    const c = active();
    const d = decisionsOf(c).find((x) => x.id === did);
    if (!c || !d) return true;
    const text = `Decided: ${d.question} → ${d.answer}${d.note ? ` (${d.note})` : ''}.`;
    if (c.streaming) {
      // Mid-turn: into the message box rather than interrupting.
      el.input.value = el.input.value.trim() ? `${el.input.value.trim()}\n${text}` : text;
      c.draft = el.input.value;
      saveDrafts();
      autoGrow();
      updateSendEnabled();
    } else {
      if (!isDesktop()) closeSheet();
      await send(text);
    }
  }
  return true;
}

$('decList').addEventListener('click', async (e) => {
  const fold = e.target.closest('[data-fold="decided"]');
  if (fold) { todoUi.showDecided = !todoUi.showDecided; renderTodoSheet(); return; }
  await decisionClick(e, renderTodoSheet);
});

// Own-words drafts survive a repaint (Claude's edits re-render the pane).
document.addEventListener('input', (e) => {
  if (!e.target.classList?.contains('dec-own-input')) return;
  const did = e.target.closest('.dec-card')?.dataset.did;
  if (did) todoUi.decOwn.set(did, e.target.value);
});

$('noteList').addEventListener('click', (e) => {
  const fold = e.target.closest('[data-fold="seen"]');
  if (fold) { todoUi.showSeen = !todoUi.showSeen; renderTodoSheet(); return; }
  const btn = e.target.closest('[data-note-act]');
  const row = btn?.closest('.note-row');
  if (!row) return;
  const { lid, nid } = row.dataset;
  if (btn.dataset.noteAct === 'toggle') {
    if (todoUi.noteOpen.has(nid)) todoUi.noteOpen.delete(nid); else todoUi.noteOpen.add(nid);
    renderTodoSheet();
  } else if (btn.dataset.noteAct === 'ack') {
    btn.disabled = true;
    listAction(lid, 'notes', nid, { seen: true });
  }
});

/** Save the step editor (title + Markdown body). An empty title deletes the step. */
function commitTodoEdit(i) {
  const c = stepsHost();
  const row = el.todoList.querySelector(`.step-row.editing[data-i="${i}"]`);
  todoUi.editing = null;
  const items = [...todoItemsOf(c)];
  if (!items[i] || !row) return renderTodoSheet();
  const text = row.querySelector('.todo-edit').value.replace(/\s+/g, ' ').trim();
  const body = row.querySelector('.step-body-input').value.replace(/\s+$/, '');
  if (!text) items.splice(i, 1);
  else if (text === items[i].text && body === (items[i].body ?? '')) return renderTodoSheet();
  else items[i] = { ...items[i], text, body };
  saveTodos(c, items);
}

el.todoBtn.addEventListener('click', () => {
  // Desktop: the button shows or hides the inspector column. (v80: it only
  // shows while the column is hidden; the column hides itself, `inspClose`.)
  if (isDesktop()) {
    const off = document.body.classList.toggle('insp-off');
    if (off) el.todoSheet.classList.remove('open'); else openTodoSheet();
    savePanels();
    return;
  }
  openTodoSheet();
});
// v100: the project page's own way back to its Steps column once hidden.
$('ppInspBtn')?.addEventListener('click', showProjectSteps);
// The Project pane's "Open the folder in Files".
$('ipProject')?.addEventListener('click', (e) => {
  if (!e.target.closest('[data-pp="brief"]') || !proj.open) return;
  el.filesSheet.classList.add('open');
  el.scrim.classList.add('open');
  browse(projectById(proj.open)?.path ?? '');
});

$('inspClose').addEventListener('click', () => {
  document.body.classList.add('insp-off');
  el.todoSheet.classList.remove('open');
  savePanels();
});

/*
 * Desktop side columns (v72): the chat list on the left, the inspector on the
 * right, each hidden or shown from the header and remembered per device —
 * which columns fit depends on the screen, so this is not a shared pref.
 */
const PANELS_KEY = 'aaa.panels';

function loadPanels() {
  try {
    const p = JSON.parse(localStorage.getItem(PANELS_KEY) || '{}');
    document.body.classList.toggle('list-off', Boolean(p.list));
    document.body.classList.toggle('insp-off', Boolean(p.insp));
    for (const k of ['list', 'insp']) if (Number.isFinite(p[`${k}W`])) colW[k] = p[`${k}W`];
  } catch { /* private mode: both shown */ }
  paintListBtn();
  applyColWidths();
}

function savePanels() {
  try {
    localStorage.setItem(PANELS_KEY, JSON.stringify({
      list: document.body.classList.contains('list-off'),
      insp: document.body.classList.contains('insp-off'),
      listW: colW.list,
      inspW: colW.insp,
    }));
  } catch { /* ignore */ }
  applyColWidths();   // showing or hiding one column changes the room the other has
}

/*
 * v100: both side columns resize by dragging their inner edge (wide screens).
 * The wanted width is kept as set; what's applied is clamped so the chat
 * column keeps MIN_MIDDLE, re-checked when the window or the other column
 * changes. Double-click / double-tap resets; arrow keys step 16px.
 */
const COLS = {
  list: { def: 300, min: 220, max: 480, prop: '--list-w', off: 'list-off' },
  insp: { def: 360, min: 300, max: 640, prop: '--insp-w', off: 'insp-off' },
};
const MIN_MIDDLE = 420;
const colW = { list: COLS.list.def, insp: COLS.insp.def };

function colShown(k) { return !document.body.classList.contains(COLS[k].off); }

/**
 * The widths the columns get right now: each its wanted width within its
 * limits; if together they'd leave the chat column under MIN_MIDDLE, the
 * inspector gives way first, then the list — but never below its default (or
 * a smaller wanted width), so a window that fitted the defaults still does.
 */
function colLayout() {
  const w = {};
  const floor = {};
  for (const k of Object.keys(COLS)) {
    w[k] = Math.max(COLS[k].min, Math.min(colW[k], COLS[k].max));
    floor[k] = Math.min(w[k], COLS[k].def);
  }
  let excess = (colShown('list') ? w.list : 0) + (colShown('insp') ? w.insp : 0) - (window.innerWidth - MIN_MIDDLE);
  for (const k of ['insp', 'list']) {
    if (excess <= 0 || !colShown(k)) continue;
    const cut = Math.min(excess, w[k] - floor[k]);
    w[k] -= cut;
    excess -= cut;
  }
  return { list: Math.round(w.list), insp: Math.round(w.insp) };
}
function colApplied(k) { return colLayout()[k]; }

function applyColWidths() {
  const root = document.documentElement.style;
  const layout = colLayout();
  for (const k of Object.keys(COLS)) {
    const w = layout[k];
    root.setProperty(COLS[k].prop, `${w}px`);
    const h = $(`${k}Resize`);
    if (!h) continue;   // an older cached index.html
    h.setAttribute('aria-valuemin', String(COLS[k].min));
    h.setAttribute('aria-valuemax', String(COLS[k].max));
    h.setAttribute('aria-valuenow', String(w));
  }
}
window.addEventListener('resize', applyColWidths);

/** Set a column's wanted width, from what's on screen (so a clamped column moves from where it is). */
function setColW(k, w) {
  colW[k] = Math.round(Math.max(COLS[k].min, Math.min(w, COLS[k].max)));
  applyColWidths();
}

const colDrag = { k: null, pointer: null, moved: false, lastTap: { k: null, t: 0 } };

document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('.col-resize');
  if (!h || !isDesktop()) return;
  e.preventDefault();
  colDrag.k = h.dataset.col;
  colDrag.pointer = e.pointerId;
  colDrag.moved = false;
  colDrag.x = e.clientX;
  colDrag.w = colApplied(colDrag.k);   // drag relative to where it was grabbed, so it doesn't jump
  h.setPointerCapture?.(e.pointerId);
  document.body.classList.add('col-resizing');
});
document.addEventListener('pointermove', (e) => {
  const k = colDrag.k;
  if (!k || e.pointerId !== colDrag.pointer) return;
  if (!colDrag.moved && Math.abs(e.clientX - colDrag.x) < 3) return;   // a tap, not a drag
  colDrag.moved = true;
  const dx = e.clientX - colDrag.x;
  setColW(k, colDrag.w + (k === 'list' ? dx : -dx));
});
function endColDrag(e) {
  const k = colDrag.k;
  if (!k || e.pointerId !== colDrag.pointer) return;
  colDrag.k = null;
  document.body.classList.remove('col-resizing');
  if (colDrag.moved) { colW[k] = colApplied(k); savePanels(); return; }
  // Two taps on the same edge within 350ms: back to the default width.
  const now = Date.now();
  if (e.type === 'pointerup' && colDrag.lastTap.k === k && now - colDrag.lastTap.t < 350) {
    colDrag.lastTap = { k: null, t: 0 };
    setColW(k, COLS[k].def);
    savePanels();
  } else colDrag.lastTap = { k, t: now };
}
document.addEventListener('pointerup', endColDrag);
document.addEventListener('pointercancel', endColDrag);
document.addEventListener('keydown', (e) => {
  const h = e.target.closest?.('.col-resize');
  if (!h || !['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
  e.preventDefault();
  const k = h.dataset.col;
  if (e.key === 'Home') setColW(k, COLS[k].def);
  else {
    // The list grows to the right; the inspector grows to the left.
    const wider = (e.key === 'ArrowRight') === (k === 'list');
    setColW(k, colApplied(k) + (wider ? 16 : -16));
  }
  savePanels();
});

/** v77: every full-height screen (chat, hubs, project and agent pages) has its own copy. */
function paintListBtn() {
  const off = document.body.classList.contains('list-off');
  for (const btn of document.querySelectorAll('.list-toggle')) {
    btn.setAttribute('aria-pressed', String(off));
    btn.setAttribute('aria-label', off ? 'Show the chat list' : 'Hide the chat list');
  }
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.list-toggle')) return;
  document.body.classList.toggle('list-off');
  paintListBtn();
  savePanels();
});

$('todoAdd').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('todoInput');
  const text = input.value.replace(/\s+/g, ' ').trim();
  if (!text) return;
  input.value = '';
  const c = stepsHost();
  saveTodos(c, [...todoItemsOf(c), { key: null, text, body: '', done: false, depth: 0 }]);
});

el.todoList.addEventListener('click', (e) => {
  if (e.target.closest('.steps-fold')) {
    todoUi.showDone = !todoUi.showDone;
    renderTodoSheet();
    return;
  }
  const c = stepsHost();
  const items = todoItemsOf(c);
  const hit = e.target.closest('[data-i]');
  if (!hit || e.target.closest('.todo-edit')) return;
  const i = Number(hit.dataset.i);
  if (!items[i]) return;
  const row = e.target.closest('.todo-row');

  const act = e.target.closest('[data-step-act]');
  if (act) {
    if (act.dataset.stepAct === 'save') commitTodoEdit(i);
    else { todoUi.editing = null; renderTodoSheet(); }
    return;
  }
  if (e.target.closest('.step-editor')) return;
  if (e.target.closest('.todo-check')) {
    saveTodos(c, items.map((t, j) => (j === i ? { ...t, done: !t.done } : t)));
  } else if (e.target.closest('.todo-del')) {
    saveTodos(c, items.filter((_, j) => j !== i));
  } else if (e.target.closest('.todo-send') && !isProjectHost(c)) {
    // Into the composer as "Step N: …", never sent on its own.
    const line = `Step ${i + 1}: ${items[i].text}`;
    const cur = el.input.value.trim();
    el.input.value = cur ? `${cur}\n${line}` : line;
    c.draft = el.input.value;
    saveDrafts();
    autoGrow();
    updateSendEnabled();
    closeSheet();
    el.input.focus();
  } else if (e.target.closest('.step-tag')) {
    // Seen it: clear the "New" / "Changed" mark.
    saveTodos(c, items.map((t, j) => (j === i ? { ...t, changed: null } : t)));
  } else if (e.target.closest('.step-edit')) {
    todoUi.editing = i;
    renderTodoSheet();
  } else if (e.target.closest('.step-title') && row && items[i].done && items[i].body) {
    const k = items[i].id ?? i;
    if (todoUi.open.has(k)) todoUi.open.delete(k); else todoUi.open.add(k);
    renderTodoSheet();
  }
});

el.todoList.addEventListener('keydown', (e) => {
  const input = e.target.closest('.todo-edit, .step-body-input');
  if (!input) return;
  const i = Number(input.dataset.i);
  if (e.key === 'Escape') { todoUi.editing = null; renderTodoSheet(); }
  // Enter in the title moves to the details; Cmd/Ctrl+Enter anywhere saves.
  else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commitTodoEdit(i); }
  else if (e.key === 'Enter' && input.classList.contains('todo-edit')) {
    e.preventDefault();
    input.closest('.step-editor')?.querySelector('.step-body-input')?.focus();
  }
});

// Copy buttons in step bodies, as in the transcript.
el.todoList.addEventListener('click', (e) => {
  const btn = e.target.closest('.code-copy');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  copyToClipboard(btn.parentElement.querySelector('code')?.textContent ?? '')
    .then((ok) => flash(btn, ok ? 'Copied' : 'Failed'))
    .catch(() => flash(btn, 'Failed'));
}, true);

/*
 * Reorder by dragging the grip. Pointer events rather than HTML5 drag-and-drop,
 * which iOS Safari does not support for this.
 */
el.todoList.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest('.todo-grip');
  if (!grip || todoUi.selecting) return;
  e.preventDefault();
  const from = Number(grip.dataset.i);
  // v86: folded done steps aren't rendered, so a row's position isn't its index.
  const rows = [...el.todoList.querySelectorAll('.todo-row')];
  todoUi.drag = { from, to: from, rows, pointer: e.pointerId };
  rows.find((r) => Number(r.dataset.i) === from)?.classList.add('dragging');
  grip.setPointerCapture?.(e.pointerId);
});
el.todoList.addEventListener('pointermove', (e) => {
  const d = todoUi.drag;
  if (!d || e.pointerId !== d.pointer) return;
  let to = Number(d.rows.at(-1).dataset.i);
  for (const row of d.rows) {
    const r = row.getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) { to = Number(row.dataset.i); break; }
  }
  d.to = to;
  for (const r of d.rows) r.classList.toggle('drop-before', Number(r.dataset.i) === to && to !== d.from);
});
function endTodoDrag(e) {
  const d = todoUi.drag;
  if (!d || e.pointerId !== d.pointer) return;
  todoUi.drag = null;
  const c = stepsHost();
  if (e.type === 'pointerup' && d.to !== d.from) {
    const to = d.to > d.from ? d.to - 1 : d.to;
    saveTodos(c, moveItem(todoItemsOf(c), d.from, to));
  } else renderTodoSheet();
}
el.todoList.addEventListener('pointerup', endTodoDrag);
el.todoList.addEventListener('pointercancel', endTodoDrag);

/*
 * v76: "Attach to next message", Select / Copy / Move and "Migrate open tasks"
 * are retired — Steps are shared and Claude reads them itself. The pickers
 * below (openTodoTargets, todosToNewChat) stay for the pick-sheet handler.
 */

/** Chat picker for copy/move, on the shared pick sheet. */
function openTodoTargets(mode) {
  const c = active();
  const items = todoItemsOf(c).filter((_, i) => todoUi.selected.has(i));
  if (!items.length) return;
  todoUi.pendingTransfer = { mode, items, from: c };
  const chats = sessionCache.filter((s) => !s.agent && !s.archived && s.id !== c.sessionId && s.messageCount);
  el.pickTitle.textContent = `${mode === 'copy' ? 'Copy' : 'Move'} ${items.length} task${items.length === 1 ? '' : 's'} to…`;
  el.pickList.innerHTML = [
    `<button class="pick-item" type="button" data-action="todo-target" data-id="">
      <span class="pick-main"><span class="pick-label">A new chat</span>
      <span class="pick-desc">Opens a fresh chat with these tasks attached to its first message.</span></span></button>`,
    ...chats.slice(0, 60).map((s) => `<button class="pick-item" type="button" data-action="todo-target" data-id="${escapeHtml(s.id)}">
      <span class="pick-main"><span class="pick-label">${escapeHtml(s.title)}</span>
      <span class="pick-desc">${relativeTime(s.lastModified)}${s.openTodos ? ` · ${s.openTodos} open tasks` : ''}</span></span></button>`),
  ].join('');
  el.pickSheet.classList.add('open');
  el.scrim.classList.add('open');
}

/**
 * Tasks into a chat that doesn't exist yet. They are held on the new
 * conversation and only moved once its first message gives it a session id
 * (flushPendingTodos), so abandoning the new chat loses nothing.
 */
function todosToNewChat(source, items, mode) {
  closeSheet();
  newSession();
  const fresh = seedTodos(active(), source, items, mode);
  showError(`New chat ready with ${fresh.length} task${fresh.length === 1 ? '' : 's'} attached`
    + `${active().todoSource ? ' — they move over when you send' : ''}.`, 'ok');
}

/** Hold tasks on an unsaved chat; `move` takes them from `source` once it has an id. */
function seedTodos(c, source, items, mode) {
  const fresh = items.map((t) => ({ key: null, text: t.text, done: false, depth: t.depth ?? 0 }));
  c.pendingTodos = fresh;
  c.todoSource = mode === 'move' && source?.sessionId ? { from: source.sessionId, items: fresh } : null;
  c.attachTodos = true;
  paintAttachments();
  updateSendEnabled();
  updateTodoBadge();
  return fresh;
}

async function flushPendingTodos(c) {
  const items = c.pendingTodos;
  const src = c.todoSource;
  c.pendingTodos = null;
  c.todoSource = null;
  if (!items?.length || !c.sessionId) return;
  try {
    let rest = items;
    if (src) {
      await api('/api/todos/transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: src.from, to: c.sessionId, items: src.items, mode: 'move' }),
      });
      rest = items.filter((t) => !src.items.some((s) => s.text === t.text));
      const from = [...convs.values()].find((x) => x.sessionId === src.from);
      if (from) from.todosStale = true;
    }
    await loadTodos(c);
    if (rest.length) await saveTodos(c, [...todoItemsOf(c), ...rest]);
  } catch (err) {
    // Put them back, so a failed flush never loses what was typed.
    c.pendingTodos = items;
    showError(`Couldn't save this chat's tasks: ${err.message}`);
  }
  afterTodoChange(c);
}

/** Folder picker for "Save tasks to…", on the shared pick sheet. */
async function openTodoFolders(dir = '') {
  todoUi.folder = dir;
  let data;
  try {
    data = await api(`/api/files?dir=${encodeURIComponent(dir)}`);
  } catch (err) {
    showError(err.message);
    return;
  }
  const dirs = (data.entries ?? []).filter((e) => e.isDir);
  el.pickTitle.textContent = 'Save tasks to…';
  el.pickList.innerHTML = [
    data.dir ? `<button class="pick-item on" type="button" data-action="todo-folder-use" data-path="${escapeHtml(data.dir)}">
      <span class="pick-main"><span class="pick-label">Use this folder</span>
      <span class="pick-desc">${escapeHtml(data.dir)}</span></span><span class="pick-tick">&#10003;</span></button>` : '',
    data.parent !== null ? `<button class="pick-item" type="button" data-action="todo-folder" data-path="${escapeHtml(data.parent ?? '')}">
      <span class="pick-main"><span class="pick-label">↑ Up</span></span></button>` : '',
    ...dirs.map((e) => `<button class="pick-item" type="button" data-action="todo-folder" data-path="${escapeHtml(e.path)}">
      <span class="ac-ico" aria-hidden="true">${ICONS.dir}</span><span class="pick-main"><span class="pick-label">${escapeHtml(e.name)}</span></span></button>`),
  ].join('') || '<div class="todo-empty">No folders here.</div>';
  el.pickSheet.classList.add('open');
  el.scrim.classList.add('open');
}

async function setTodoFolder(folder) {
  const c = active();
  if (!c?.sessionId) return;
  try {
    setTodos(c, await api(`/api/sessions/${encodeURIComponent(c.sessionId)}/todos/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder }),
    }));
    showError(folder ? `Tasks saved to ${c.todos.location.path}` : 'Tasks moved back to app storage.', 'ok');
  } catch (err) {
    showError(err.message);
  }
  el.pickSheet.classList.remove('open');
  renderTodoSheet();
}

el.pickList.addEventListener('click', async (e) => {
  const item = e.target.closest('.pick-item[data-action]');
  if (!item) return;
  const { action } = item.dataset;
  if (action.startsWith('proj-')) { await handleProjectPick(item); return; }
  if (action === 'todo-folder') { openTodoFolders(item.dataset.path); return; }
  if (action === 'todo-folder-use') { setTodoFolder(item.dataset.path); return; }
  if (action !== 'todo-target') return;

  const t = todoUi.pendingTransfer;
  todoUi.pendingTransfer = null;
  if (!t) return;
  const to = item.dataset.id;
  todoUi.selecting = false;
  todoUi.selected.clear();
  if (!to) { todosToNewChat(t.from, t.items, t.mode); return; }
  try {
    const out = await api('/api/todos/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: t.from.sessionId, to, items: t.items, mode: t.mode }),
    });
    setTodos(t.from, out.from);
    todoCounts.set(to, out.to.items.filter((x) => !x.done).length);
    const target = [...convs.values()].find((x) => x.sessionId === to);
    if (target) setTodos(target, out.to);
    const name = sessionCache.find((s) => s.id === to)?.title ?? 'that chat';
    showError(`${t.mode === 'copy' ? 'Copied' : 'Moved'} ${t.items.length} task${t.items.length === 1 ? '' : 's'} to “${name}”.`, 'ok');
  } catch (err) {
    showError(err.message);
  }
  el.pickSheet.classList.remove('open');
  afterTodoChange(t.from);
});

$('todoLocBtn').addEventListener('click', () => {
  const c = active();
  if (!c?.sessionId) return;
  if (c.todos?.location?.kind === 'workspace') {
    if (window.confirm('Move this chat\'s tasks out of the workspace? The workspace copy is removed.')) setTodoFolder(null);
  } else openTodoFolders(todoUi.folder || '');
});
$('todoChoose').addEventListener('click', () => openTodoFolders(''));
$('todoRecreate').addEventListener('click', () => {
  const c = active();
  if (!c?.todos) return;
  // Writes the list as shown back to the recorded path. With no tasks there is
  // nothing to recreate, which is the same as having no file.
  saveTodos(c, [...c.todos.items]);
});

el.todoFilter.addEventListener('click', () => {
  state.onlyTodos = !state.onlyTodos;
  el.todoFilter.setAttribute('aria-pressed', String(state.onlyTodos));
  el.todoFilter.classList.toggle('on', state.onlyTodos);
  refreshSessions();
});

/* ---------------- slash commands ---------------- */

function cacheSlashCommands(init) {
  if (!Array.isArray(init.slash_commands)) return;
  try {
    localStorage.setItem(COMMANDS_KEY, JSON.stringify(init.slash_commands));
  } catch { /* ignore */ }
}

export function loadSlashCommands() {
  try {
    return JSON.parse(localStorage.getItem(COMMANDS_KEY) || '[]');
  } catch {
    return [];
  }
}

/* ---------------- boot ---------------- */

async function boot() {
  const lastSessionId = loadPrefs();
  loadTabs();
  updateRunBar();

  newSession();   // always have somewhere to type
  // v72: the chat list from the device copy straight away, and the status
  // request alongside the sync pull instead of after it. Restoring the last
  // chat still waits for the pull (it must not add a tab before the shared
  // set is known: the v67 ghost tab).
  //
  // v99: the device copy waits for the shared open set too (TABS_WAIT_MS at
  // most), so the Open section, grid and switcher never draw a stale set
  // that the server then takes away.
  const pulled = pullSync();
  if (!localTabsFresh()) await Promise.race([pulled, new Promise((r) => setTimeout(r, TABS_WAIT_MS))]);
  sync.tabsKnown = true;
  renderTabs();
  paintFromDevice();
  const statusReq = api('/api/status');
  statusReq.catch(() => {});   // handled below
  // v99: which running chats are waiting on an answer — only those may reopen themselves.
  const inboxReq = fetchInbox({ paint: false }).then(() => ({ items: inbox.items }));
  // Shared tabs and prefs before anything else runs, so the running-chat tabs
  // added below are pushed as additions to the shared set, not replaced by it.
  await pulled;

  try {
    const status = await statusReq;
    state.status = status;
    applyProjectsSetting(status.projects);
    updateRunBar();
    updateHeaderMeta();
    updateInfoPanel();
    paintFolder();

    // Reattach every run still going server-side, not just one: a reload must
    // not orphan work started in another chat.
    //
    // v99: but a running chat no longer forces itself back into the open set.
    // Every device did this on every launch, so a chat closed on one device
    // while its turn or background task was still going came back on the next
    // refresh anywhere, and was pushed to every device (the "closed chat
    // reopens"). A closed chat still runs, shows its status in the list and
    // reaches the Inbox; it reopens on its own only when it is waiting on you.
    const waiting = new Set(((await inboxReq)?.items ?? []).map((it) => it.sessionId));
    for (const run of status.activeRuns ?? []) {
      if (!run.sessionId) continue;
      if (!convs.has(run.sessionId)) {
        try {
          const session = await api(`/api/sessions/${encodeURIComponent(run.sessionId)}`);
          const c = makeConv({ key: run.sessionId, sessionId: run.sessionId, title: session.title });
          c.messages = hydrateMessages(session);
          c.knownModified = session.lastModified ?? null;
          rebuildAgentIdx(c);
          applySessionSettings(c, session.settings);
          c.context = session.context ?? null;
          convs.set(run.sessionId, c);
        } catch { continue; }
      }
      if (run.background) attachBg(convs.get(run.sessionId), run.runId, 0);
      else {
        const rc = convs.get(run.sessionId);
        // v9: the stream replays from its start, and the transcript on disk
        // already holds what the run has written so far. Without this the
        // turn showed twice on a device opened mid-turn.
        if (rc.runId !== run.runId) dropRunMessages(rc, run.startedAt);
        attach(rc, run.runId, 0);
      }
      if (waiting.has(run.sessionId)) addTab(run.sessionId, 'boot-waiting');
    }
  } catch (err) {
    showError(err.message);
  }

  // Reopen the chat this device last had on screen only if it is still an open
  // tab. Tabs are shared but the chat on screen is not: a chat closed on
  // another device was otherwise reopened here on the next launch and pushed
  // back to every device as a new tab (the "ghost tab" after a restart).
  // `tabs` is the shared set by now, or this device's own copy if offline.
  const restore = lastSessionId && tabs.some((t) => t.key === lastSessionId) ? lastSessionId : null;
  if (restore && !convs.has(restore)) {
    await openSession(restore).catch(() => {});
  } else if (restore) {
    switchTo(restore);
  }

  refreshSessions();
  openSyncStream();   // v99
  if (isDesktop()) applyDocking();
  maybeShowInstallHint();
}

function maybeShowInstallHint() {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = window.navigator.standalone === true
    || window.matchMedia('(display-mode: standalone)').matches;
  if (isIos && !standalone && !localStorage.getItem('aaa.installDismissed')) {
    el.installHint.hidden = false;
  }
}

/* ---------------- events ---------------- */

el.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  const c = active();
  const text = el.input.value.trim();
  // While a turn is running the button stops it — unless something has been
  // typed, in which case sending redirects the turn instead. No extra chrome,
  // and it matches what typing during an answer is meant to express.
  if (c?.streaming) {
    if (text) { steer(c, text); return; }
    // v104: only the button stops a turn. Shift/Cmd+Return with an empty box
    // used to stop it too, and a second press of Send (now Stop) right after
    // sending did the same: both lost the message (2026-11-15).
    if (e.submitter !== el.sendBtn) return;
    if (c.lastSent && Date.now() - c.lastSent.at < STOP_GRACE_MS) return;
    stop();
    return;
  }
  const hasAttachments = c?.attachments.some((a) => a.status === 'ok') || hasTodoAttachment(c);
  if (text || hasAttachments) send(text);
});

/** Interrupt the running turn and redirect it with a new message. */
async function steer(c, text) {
  if (!c.sessionId) { showError('This chat has not started yet.'); return; }
  el.input.value = '';
  c.draft = '';
  autoGrow();
  updateSendEnabled();
  try {
    const run = await api('/api/chat/steer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: c.sessionId, message: text }),
    });
    c.lastSeq = 0;
    attach(c, run.runId);
  } catch (err) {
    showError(err.message);
  }
}

$('attachBtn').addEventListener('click', () => el.fileInput.click());

// Pasted images arrive as clipboard files; route them through the same upload
// path as the attach button so they land in the workspace and get referenced.
el.input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length) return;
  e.preventDefault();
  attachFiles(files);
});

el.fileInput.addEventListener('change', () => {
  const files = [...el.fileInput.files];
  el.fileInput.value = '';
  if (files.length) attachFiles(files);
});

el.attachments.addEventListener('click', (e) => {
  if (e.target.closest('button[data-brief-detach]')) {
    const c = active();
    if (c) c.projectHeader = null;
    paintAttachments();
    return;
  }
  if (e.target.closest('button[data-todo-detach]')) {
    const c = active();
    if (c) c.attachTodos = false;
    paintAttachments();
    updateSendEnabled();
    renderTodoSheet();
    return;
  }
  const btn = e.target.closest('button[data-idx]');
  if (!btn) return;
  active()?.attachments.splice(Number(btn.dataset.idx), 1);
  paintAttachments();
  updateSendEnabled();
});

$('filesBtn').addEventListener('click', () => {
  el.filesSheet.classList.add('open');
  el.scrim.classList.add('open');
  browse(state.browseDir);
});

el.filesUp.addEventListener('click', () => {
  const parent = state.browseDir.includes('/')
    ? state.browseDir.slice(0, state.browseDir.lastIndexOf('/'))
    : '';
  browse(parent);
});

el.filesZip.addEventListener('click', () => downloadFolder(state.browseDir, el.filesZip));

el.fileList.addEventListener('click', (e) => {
  const zip = e.target.closest('.file-zip');
  if (zip) {
    downloadFolder(zip.dataset.zip, zip);
    return;
  }
  const row = e.target.closest('.file-row');
  if (!row) return;
  if (row.dataset.dir) browse(row.dataset.path);
  else downloadFile(row.dataset.path, row);
});

el.input.addEventListener('input', () => {
  const c = active();
  if (c) c.draft = el.input.value;
  autoGrow();
  updateSendEnabled();
  // Typing during a turn flips the button between stop and redirect.
  if (c?.streaming) setStreamingUI();
});

/*
 * `kb-open` drops the composer's home-indicator padding while the keyboard
 * covers it. Driven by focus rather than by a measured keyboard height: on
 * iPhone iOS shrinks the *layout* viewport as well as the visual one, so the
 * measurement collapses to ~0, the class never applied, and the retained 34px
 * inset showed as a gap between the composer and the keyboard. iPad and
 * Windows shrink only the visual viewport, which is why they looked right.
 */
el.input.addEventListener('focus', () => { el.app.classList.add('kb-open'); applyViewport(); });

/*
 * Two guards against the send button needing a second tap on iOS.
 *
 * Tapping outside the textarea blurs it, which drops `kb-open` and grows the
 * composer's bottom padding by the safe-area inset (~34px with a home
 * indicator). That moves the button out from under the finger between
 * touchstart and click, so the first tap only dismissed the keyboard.
 *
 * 1. Suppress the blur entirely for composer buttons: preventing `pointerdown`
 *    stops the focus change while still dispatching `click`.
 * 2. Defer removing the class, so any blur that does slip through cannot
 *    reflow the layout underneath an in-flight tap.
 */
for (const btn of [el.sendBtn, $('attachBtn')]) {
  btn.addEventListener('pointerdown', (e) => e.preventDefault());
  btn.addEventListener('mousedown', (e) => e.preventDefault());
}

let kbBlurTimer = null;
el.input.addEventListener('blur', () => {
  clearTimeout(kbBlurTimer);
  kbBlurTimer = setTimeout(() => {
    if (!(el.input.isEditor ? el.input.hasFocus : document.activeElement === el.input)) el.app.classList.remove('kb-open');
    applyViewport();
  }, 200);
});

// Persist drafts on the way out, so a force-quit doesn't lose typing.
window.addEventListener('pagehide', () => {
  const c = active();
  if (c) c.draft = el.input.value;
  saveDrafts();
});

/**
 * Carry a list marker onto the next line, the way a markdown editor does.
 * Only runs where Enter would have inserted a newline anyway; an empty item
 * ends the list instead of adding another bullet.
 * v87: task items carry an empty box on, quotes carry `> ` on, nothing
 * carries inside a code block, and an empty nested item steps out a level.
 */
function continueList() {
  if (el.input.inCode?.()) return false;
  const v = el.input.value;
  const caret = el.input.selectionStart ?? v.length;
  const lineStart = v.lastIndexOf('\n', caret - 1) + 1;
  const line = v.slice(lineStart, caret);
  const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s)?(.*)$/)
    ?? line.match(/^(\s*)((?:>\s?)+)()(.*)$/);
  if (!m) return false;

  const [, indent, marker, task, rest] = m;
  const quote = marker.startsWith('>');
  if (!rest.trim()) {
    // Empty nested item: out one level, as Obsidian does (Shift+Tab).
    if (indent && !quote && el.input.indentList?.(-1)) return true;
    el.input.value = v.slice(0, lineStart) + v.slice(caret);
    el.input.setSelectionRange(lineStart, lineStart);
  } else {
    const next = quote ? marker.replace(/\s*$/, ' ')
      : /^\d/.test(marker) ? `${parseInt(marker, 10) + 1}${marker.slice(-1)} `
        : `${marker} `;
    const insert = `\n${indent}${next}${task ? '[ ] ' : ''}`;
    el.input.value = v.slice(0, caret) + insert + v.slice(caret);
    const pos = caret + insert.length;
    el.input.setSelectionRange(pos, pos);
  }

  const c = active();
  if (c) c.draft = el.input.value;
  autoGrow();
  return true;
}

const coarse = window.matchMedia('(pointer: coarse)').matches;

/*
 * v78: what Enter does in the live-preview editor, which handles it through
 * its own keymap (iOS included: CodeMirror maps the software keyboard's
 * insertParagraph to Enter). Same rules as the textarea's listeners below:
 * the @ / slash menu owns Enter while open; otherwise Enter is a newline that
 * carries a list marker on.
 */
function composerEnter(shift, mod = false) {
  if (autocomplete.isActive()) return true;
  // v86: every device sends on Shift+Enter or Cmd/Ctrl+Enter and keeps Enter
  // for new lines (desktop to match the iPhone and iPad; v79 had a
  // desktop send on Enter).
  if ((mod || shift) && keySends()) { el.composer.requestSubmit(); return true; }
  return continueList();
}

/*
 * v88: an on-screen keyboard's Return can arrive with shiftKey set — iOS
 * reports its auto-capitalisation shift (start of a line, after a full stop).
 * v90 (numbered v89 in the code until the clash with the Mermaid release): that wasn't enough on the iPhone — the second Return still sent
 * (reported 2026-10-05). Which path fired is unknown: WebKit isn't testable
 * here, so it may be that the keyboard height read 0 or the key arrived with
 * another modifier. The rule: on a phone no key sends at all, only the
 * send button. iPad and desktop keep Shift/Ctrl/Cmd+Return, except while an
 * on-screen keyboard is up.
 */
const phone = coarse && Math.min(screen.width, screen.height) < 600;

function keySends() {
  if (phone) return false;
  if (!modifierHeld()) return false;
  return !(coarse && (state.viewport?.keyboard ?? 0) > KEYBOARD_MIN_PX);
}

/*
 * v91: the iPad's on-screen keyboard sent on the second Return too,
 * so the keyboard-height test isn't reliable there either. A real Shift,
 * Ctrl or Cmd fires its own keydown before Return; iOS's auto-capitalisation
 * shift only sets shiftKey on the Return (inference — not testable in
 * WebKit here). So a modifier only counts while its key is actually down.
 */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Meta']);
const modifiersDown = new Set();
window.addEventListener('keydown', (e) => { if (MODIFIER_KEYS.has(e.key)) modifiersDown.add(e.key); }, true);
window.addEventListener('keyup', (e) => { if (MODIFIER_KEYS.has(e.key)) modifiersDown.delete(e.key); }, true);
window.addEventListener('blur', () => modifiersDown.clear());

function modifierHeld() {
  return modifiersDown.size > 0;
}

el.input.addEventListener('keydown', (e) => {
  // Hardware keyboards only. iOS software keyboards often report
  // key: "Unidentified" (keyCode 229) while composing, so Enter cannot be
  // detected here at all — the newline is handled in `beforeinput` instead.
  // Never while the @ / slash menu is engaged: that Enter picks a suggestion.
  // Sending here first is how a half-typed "@ac" went out as a message.
  // v86: same rule as composerEnter(): Shift or Cmd/Ctrl+Enter sends everywhere.
  const send = (e.metaKey || e.ctrlKey || e.shiftKey) && keySends();
  if (e.key === 'Enter' && send && !e.defaultPrevented && !e.isComposing
    && !autocomplete.isActive()) {
    e.preventDefault();
    el.composer.requestSubmit();
  }
});

/*
 * List continuation runs off `beforeinput`, which iOS does populate with a
 * reliable `inputType`, unlike keydown. Hooking Enter in keydown meant this
 * silently did nothing on a phone while working on desktop.
 */
el.input.addEventListener('beforeinput', (e) => {
  if (el.input.isEditor) return;   // the editor routes Enter through composerEnter()
  if (e.inputType !== 'insertLineBreak' && !(e.inputType === 'insertText' && e.data === '\n')) return;
  if (continueList()) e.preventDefault();
});

el.transcript.addEventListener('scroll', () => {
  const nearBottom = el.transcript.scrollHeight - el.transcript.scrollTop - el.transcript.clientHeight < 60;
  state.atBottom = nearBottom;
  el.jumpBtn.hidden = nearBottom;
});

const TURN_OFFSET = 12;   // breathing room above the message we align to

/**
 * Scroll to the previous/next message the user sent, so earlier instructions
 * can be found without trawling the transcript.
 *
 * Decided by position, strictly: Up goes to the nearest turn whose aligned
 * position is above where you are now; Down to the nearest one below, and
 * past the last turn to the bottom of the chat. The old version first picked
 * "the turn you are in" and stepped from it, so at the bottom of a long reply
 * Up skipped your last message and Down did Up's job.
 */
const TURN_EPS = 6;   // px of slack, so a turn you are aligned to counts as "here"

function turnTarget(tops, cur, max, direction) {
  const aligned = tops.map((t) => Math.min(Math.max(0, t - TURN_OFFSET), max));
  if (direction < 0) {
    for (let i = aligned.length - 1; i >= 0; i -= 1) {
      if (aligned[i] < cur - TURN_EPS) return { top: aligned[i], bottom: false };
    }
    return null;   // already at or above the first turn
  }
  const next = aligned.find((a) => a > cur + TURN_EPS);
  if (next !== undefined) return { top: next, bottom: next >= max - TURN_EPS };
  // Past every turn: the bottom of the chat, or nothing if already there.
  return cur < max - TURN_EPS ? { top: max, bottom: true } : null;
}

function jumpTurn(direction) {
  const c = active();
  if (!c) return;
  const tops = c.messages
    .map((m, i) => (m.role === 'user' ? nodes[i]?.offsetTop : null))
    .filter((t) => typeof t === 'number');
  const max = el.transcript.scrollHeight - el.transcript.clientHeight;
  const target = turnTarget(tops, el.transcript.scrollTop, max, direction);
  if (!target) return;
  // Reaching the bottom resumes following the stream, as "Jump to latest" does.
  state.atBottom = target.bottom;
  el.jumpBtn.hidden = target.bottom;
  el.transcript.scrollTo({ top: target.top, behavior: 'smooth' });
}

el.turnUp.addEventListener('click', () => jumpTurn(-1));
el.turnDown.addEventListener('click', () => jumpTurn(1));

el.jumpBtn.addEventListener('click', () => {
  settling = null;
  state.atBottom = true;
  el.jumpBtn.hidden = true;
  el.transcript.scrollTop = el.transcript.scrollHeight;
});

/*
 * Tap a blurred chat to watch it for the rest of this turn. Capture phase,
 * so the tap only reveals — it must not also press whatever button was under
 * the blur. Per conversation, cleared when the next fresh turn is sent.
 */
el.transcript.addEventListener('click', (e) => {
  if (!el.transcript.classList.contains('blurred')) return;
  e.preventDefault();
  e.stopPropagation();
  const c = active();
  if (c) c.peek = true;
  applyStatus();
}, true);

// Keep the plan notes draft on the message, so a repaint mid-typing keeps it.
el.transcript.addEventListener('input', (e) => {
  if (!e.target.classList?.contains('perm-feedback')) return;
  const msg = active()?.messages[Number(e.target.closest('.msg')?.dataset.index)];
  if (msg) msg.feedback = e.target.value;
});

/**
 * A press on a prompt card's button: pick, open/close plan notes, or decide.
 * v74: shared by the transcript and the Inbox, so a prompt answered from
 * either behaves identically. `repaint` redraws the card from `msg`.
 */
async function permAction(permBtn, { msg, node, sessionId, repaint, ownWords }) {
  const action = permBtn.dataset.action;
  // Choosing an option on a multi-question card is a selection, not a send.
  if (action === 'pick') {
    const qi = Number(permBtn.dataset.q);
    const q = questionList(msg)[qi];
    const opt = q?.options[Number(permBtn.dataset.o)];
    if (!opt) return;
    msg.picks ??= [];
    const cur = msg.picks[qi] ?? [];
    msg.picks[qi] = q.multiSelect
      ? (cur.includes(opt.label) ? cur.filter((l) => l !== opt.label) : [...cur, opt.label])
      : [opt.label];
    repaint();
    return;
  }
  // Opening or closing the plan notes box is local UI, not a decision.
  if (action === 'revise' || action === 'revise-cancel') {
    msg.revising = action === 'revise';
    repaint();
    if (msg.revising) node.querySelector('.perm-feedback')?.focus();
    return;
  }

  const decision = permBtn.dataset.decision;
  const answer = permBtn.dataset.feedback
    ? (node.querySelector('.perm-feedback')?.value ?? '').trim().slice(0, PLAN_FEEDBACK_MAX)
    : permBtn.dataset.compose
      ? composeAnswers(msg).slice(0, PLAN_FEEDBACK_MAX)
      : (permBtn.dataset.answer ?? '');
  // "In my own words" on a multi-question card drops any half-made picks.
  if (decision === 'answer' && !answer) msg.picks = [];
  // Structured answers make the reply a real tool result, not a denial.
  const answers = decision === 'answer' && answer && msg.question
    ? answersMap(msg, permBtn.dataset.compose ? null : answer)
    : undefined;
  // Paint the outcome immediately; the server echoes it back as
  // permission_decided, which is what a replaying client relies on.
  msg.decision = decision;
  msg.answer = answer;
  repaint();
  try {
    await api('/api/chat/permission', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, requestId: msg.requestId, decision, answer, answers }),
    });
    if (decision === 'answer' && !answer) ownWords?.();
  } catch (err) {
    msg.decision = null;
    repaint();
    showError(err.message);
  }
}

el.transcript.addEventListener('click', async (e) => {
  const toggle = e.target.closest('.disclosure');
  if (toggle) {
    const panel = toggle.nextElementSibling;
    const open = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!open));
    if (panel) panel.hidden = open;
    return;
  }

  const permBtn = e.target.closest('.perm-btn, .perm-opt');
  if (permBtn) {
    const node = permBtn.closest('.msg');
    const c = active();
    const i = Number(node?.dataset.index);
    const msg = c?.messages[i];
    if (!c || !msg) return;
    await permAction(permBtn, {
      msg, node, sessionId: c.sessionId,
      repaint: () => { paintAt(c, i); applyStatus(); },
      // "In my own words" hands the turn back — put the cursor where it belongs.
      ownWords: () => el.input.focus(),
    });
    return;
  }


});

/*
 * Copy has its own listener, registered in the capture phase and NOT async.
 *
 * Safari ties clipboard access to a live user gesture, and an async handler can
 * lose that claim — the shared transcript handler is `async` and awaits in
 * other branches. Isolating copy keeps `writeText` in the same synchronous turn
 * as the tap that triggered it.
 */
el.transcript.addEventListener('click', (e) => {
  const msgBtn = e.target.closest('.msg-copy');
  if (msgBtn) {
    e.preventDefault();
    e.stopPropagation();
    const node = msgBtn.closest('.msg');
    const msg = active()?.messages[Number(node?.dataset.index)];
    const label = msgBtn.querySelector('span');
    copyToClipboard(msg?.text ?? '')
      .then((ok) => { label.textContent = ok ? 'Copied' : 'Failed'; })
      .catch(() => { label.textContent = 'Failed'; })
      .finally(() => setTimeout(() => { label.textContent = 'Copy'; }, 1400));
    return;
  }
  const btn = e.target.closest('.code-copy');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const code = btn.parentElement.querySelector('code');
  copyToClipboard(code?.textContent ?? '')
    .then((ok) => flash(btn, ok ? 'Copied' : 'Failed'))
    .catch(() => flash(btn, 'Failed'));
}, true);

function flash(btn, word) {
  btn.textContent = word;
  setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
}

/**
 * Write to the clipboard, with a fallback for when the async API refuses.
 *
 * `navigator.clipboard` is the right path, but Safari rejects it whenever it
 * decides the user gesture has lapsed, and reports nothing useful when it does.
 * The `execCommand` route is deprecated and synchronous, which is exactly why
 * it still works where the modern one does not.
 */
function copyToClipboard(text) {
  if (!text) return Promise.resolve(false);
  const legacy = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    // Off-screen but focusable, and readOnly so iOS does not raise the keyboard.
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(ta);
    const range = document.createRange();
    range.selectNodeContents(ta);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    ta.setSelectionRange(0, text.length);   // iOS ignores select() on readonly
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    sel.removeAllRanges();
    ta.remove();
    return ok;
  };

  if (!navigator.clipboard?.writeText) return Promise.resolve(legacy());
  return navigator.clipboard.writeText(text).then(() => true, () => legacy());
}

el.sessionList.addEventListener('click', (e) => {
  const agentCard = e.target.closest('.ag-card');
  if (agentCard) { openAgentPage(agentCard.dataset.agent); return; }

  const row = e.target.closest('.session-row');
  if (!row) return;
  if (e.target.closest('.row-menu')) { openRowMenu(row); return; }
  if (e.target.closest('.oc-close')) {
    // Close the open chat; it drops into Today / Yesterday… below.
    closeTab(row.dataset.key);
    paintSessions(sessionCache);
    return;
  }
  if (!e.target.closest('.session')) return;
  const key = row.dataset.key;
  if (convs.has(key)) { closeDrawer(); switchTo(key); }
  else if (row.dataset.id) openSession(row.dataset.id);
});

function startRename(row) {
  if (row.querySelector('.rename-input')) return;
  const id = row.dataset.id;
  if (!id) return;   // an unsaved chat has no session to name yet
  const current = row.querySelector('b')?.textContent ?? '';
  row.innerHTML = `<input class="rename-input" type="text" value="${escapeHtml(current)}"
    placeholder="Name this conversation" enterkeyhint="done">`;
  const input = row.querySelector('.rename-input');
  input.focus();
  input.select();

  let settled = false;
  const commit = async (save) => {
    if (settled) return;
    settled = true;
    if (save) {
      try {
        const res = await api(`/api/sessions/${encodeURIComponent(id)}/name`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: input.value }),
        });
        const c = convs.get(id);
        if (c && res.name) {
          c.title = res.name;
          if (c === active()) el.title.textContent = res.name;
        }
      } catch (err) {
        showError(err.message);
      }
    }
    refreshSessions();
  };

  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
    if (ev.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
}

/**
 * Rename from the conversation header. Same inline-editor approach as the
 * drawer; prompt() is unreliable in a standalone iOS PWA.
 */
function startTitleRename() {
  const c = active();
  if (!c?.sessionId || el.title.querySelector('.title-input')) return;

  const before = c.title;
  el.title.innerHTML = '<input class="title-input" type="text" enterkeyhint="done">';
  const input = el.title.querySelector('.title-input');
  input.value = before;
  input.focus();
  input.select();

  let settled = false;
  const commit = async (save) => {
    if (settled) return;
    settled = true;
    const wanted = input.value;
    el.title.textContent = c.title;
    if (!save || wanted === before) return;
    try {
      const res = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}/name`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: wanted }),
      });
      c.title = res.name || before;
      el.title.textContent = c.title;
      refreshSessions();
    } catch (err) {
      showError(err.message);
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(true); }
    if (e.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
}

el.title.addEventListener('click', startTitleRename);

el.viewSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-view]');
  if (!btn) return;
  if (isDesktop()) { openHub(btn.dataset.view); return; }   // v77: wide screens open the hub
  state.view = btn.dataset.view;
  syncViewSeg();
  refreshSessions();
});

el.chatSearch.addEventListener('input', () => {
  state.chatQuery = el.chatSearch.value;
  refreshSessions();
});

el.archToggle.addEventListener('click', () => {
  state.showArchived = !state.showArchived;
  el.archToggle.textContent = state.showArchived ? 'Show active' : 'Show archived';
  el.archToggle.classList.toggle('on', state.showArchived);
  refreshSessions();
});


el.menuBtn.addEventListener('click', () => (isDesktop() ? openHub('chats') : openGrid()));
$('settingsBtn').addEventListener('click', openSheet);

/* ⋯ menu: Files, previous/next of my messages, Settings. Any item closes it. */
function setMoreMenu(open) {
  el.moreMenu.hidden = !open;
  el.moreBtn.setAttribute('aria-expanded', String(open));
}
el.moreBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setMoreMenu(el.moreMenu.hidden);
});
el.moreMenu.addEventListener('click', () => setMoreMenu(false));
document.addEventListener('click', (e) => {
  if (!el.moreMenu.hidden && !e.target.closest('#moreMenu')) setMoreMenu(false);
});
el.sheet.addEventListener('click', (e) => {
  const nav = e.target.closest('[data-goto]');
  if (nav) showSettingsPage(nav.dataset.goto);
});
$('setBack').addEventListener('click', () => showSettingsPage('main'));
$('newBtn').addEventListener('click', newSession);
$('refreshBtn').addEventListener('click', refreshSessions);
el.scrim.addEventListener('click', () => { closeDrawer(); closeSheet(); });

$('installDismiss').addEventListener('click', () => {
  el.installHint.hidden = true;
  try { localStorage.setItem('aaa.installDismissed', '1'); } catch { /* ignore */ }
});

$('debugBtn').addEventListener('click', () => {
  const on = document.body.classList.toggle('debug-layout');
  $('debugBtn').textContent = on ? 'Hide layout outlines' : 'Show layout outlines';
  applyViewport();
  updateInfoPanel();
});

el.copyResume.addEventListener('click', () => {
  const id = active()?.sessionId;
  if (id) copyText(el.copyResume, `claude --resume ${id}`, 'Copy resume command');
});

el.copyId.addEventListener('click', () => {
  const id = active()?.sessionId;
  if (id) copyText(el.copyId, id, 'Copy ID');
});

el.runbar.addEventListener('click', (e) => {
  const chip = e.target.closest('.run-chip');
  if (chip) openPicker(chip.dataset.pick);
});

el.pickList.addEventListener('click', async (e) => {
  const item = e.target.closest('.pick-item');
  // Task-list targets and folders reuse this sheet; they have their own handler.
  if (!item || item.dataset.action) return;
  const { kind, value } = item.dataset;
  const c = active();

  // The conversation owns the setting; `state` only seeds the next new chat.
  if (c) c[kind] = value || null;
  state[kind] = value;
  savePrefs();
  updateRunBar();
  updateHeaderMeta();
  closeSheet();

  if (!c?.sessionId) {
    // No session to record against yet. Hold the choice and flush it once the
    // id arrives, or a setting picked before the first message would be kept
    // only as a launch value and lose to the transcript on the next open.
    if (c) c.chosenPending = { ...(c.chosenPending ?? {}), [kind]: value || '' };
    return;
  }
  try {
    const res = await api('/api/chat/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: c.sessionId,
        model: c.model ?? '',
        effort: c.effort ?? '',
        permissionMode: c.permissionMode ?? '',
        // Only the setting actually touched is recorded as a choice. Pinning
        // all three would freeze model and effort the user never changed.
        chosen: { [kind]: value || '' },
      }),
    });
    /*
     * Effort is fixed when the process starts, so changing it tears the process
     * down. Say so — the next message is slower by one respawn and the user
     * should not be left guessing why.
     */
    if (res.restarted) {
      showError('Effort changed — this chat restarts on the next message.', 'ok');
    } else if (res.failed?.length) {
      // A live change can be refused — `auto` needs a model that supports the
      // classifier, so Haiku rejects it. Say which setting did not take.
      const f = res.failed[0];
      showError(`${f.setting} not applied: ${f.message}`, 'warn');
      // Re-read from the server rather than leave the chip asserting something
      // the conversation is not actually using.
      const fresh = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}`);
      applySessionSettings(c, fresh.settings);
      updateRunBar();
    }
  } catch (err) {
    showError(err.message);
  }
});

/* ---------------- viewport ---------------- */

const vv = window.visualViewport;

function safeAreaBottom() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--sab');
  return parseFloat(raw) || 0;
}

const KEYBOARD_MIN_PX = 80;

function applyViewport() {
  if (!vv) return;
  const layoutHeight = document.documentElement.clientHeight;
  const covered = Math.max(0, layoutHeight - vv.height - vv.offsetTop);
  /*
   * v79: iPad with a Magic Keyboard shows a small shortcut-bar pill instead of
   * a keyboard. Under KEYBOARD_MIN_PX it was ignored, so the pill sat on the
   * model chips and half the message box. While typing, any covered strip
   * counts; and if iOS reports none at all (the pill floats), the composer
   * keeps clear of it with `kb-hw` (app.css). Inferred from a user report —
   * not reproducible headless.
   */
  const typing = el.input.isEditor ? el.input.hasFocus : document.activeElement === el.input;
  const keyboard = covered > KEYBOARD_MIN_PX || (typing && covered >= 8) ? Math.round(covered) : 0;
  el.app.classList.toggle('kb-hw', typing && !keyboard && coarse && window.innerWidth >= 768);
  /*
   * v72: iOS can also *scroll* the layout viewport to keep the composer in
   * view — seen on iPad with a Magic Keyboard, whose shortcut bar is shorter
   * than KEYBOARD_MIN_PX. `.app` is fixed to the layout viewport, so its top
   * (the header) scrolled off screen. When that happens, pin the app to the
   * visible area instead. Not while pinch-zoomed: then the shift is the zoom.
   */
  const shift = vv.scale <= 1.01 ? Math.round(vv.offsetTop) : 0;
  if (shift > 0) {
    el.app.style.top = `${shift}px`;
    el.app.style.bottom = `${Math.round(covered)}px`;
  } else {
    el.app.style.top = '';
    el.app.style.bottom = keyboard ? `${keyboard}px` : '';
  }

  state.viewport = {
    innerHeight: window.innerHeight,
    layoutHeight,
    vvHeight: Math.round(vv.height),
    vvOffsetTop: Math.round(vv.offsetTop),
    safeAreaBottom: safeAreaBottom(),
    keyboard,
    shift,
    appBottom: Math.round(el.app.getBoundingClientRect().bottom),
    standalone: window.navigator.standalone === true
      || window.matchMedia('(display-mode: standalone)').matches,
  };

  stickToBottom();
}

if (vv) {
  vv.addEventListener('resize', applyViewport);
  vv.addEventListener('scroll', applyViewport);
  window.addEventListener('orientationchange', () => setTimeout(applyViewport, 300));
  applyViewport();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // Re-attach any conversation whose stream iOS killed while backgrounded.
  for (const c of convs.values()) {
    if (c.streaming && c.runId && (!c.es || c.es.readyState === EventSource.CLOSED)) {
      attach(c, c.runId, c.lastSeq);
    }
  }
});

if ('serviceWorker' in navigator) {
  // v82: since v78's top-level await (the editor import) this module can finish
  // after `load` has fired, so a load listener alone never ran and fresh
  // installs got no service worker (no offline shell, Web Push never ready).
  const registerSw = () => navigator.serviceWorker.register('/sw.js').catch(() => { /* non-fatal */ });
  if (document.readyState === 'complete') registerSw();
  else window.addEventListener('load', registerSw);
}

/* ---------------- new builds and live sync (v99) ---------------- */

/*
 * The shell now comes from the device first (sw.js), so a new build is found
 * in the background: the worker fetches index.html behind the launch and
 * posts `shell-updated` when its asset versions changed. The app then reloads
 * once — straight away if you haven't started doing anything, else it offers
 * a reload instead of pulling the page out from under you.
 */
const QUIET_RELOAD_MS = 10_000;   // a reload this soon after launch can't lose anything you did
const launchedAt = Date.now();
let updateReady = false;

function canReloadQuietly() {
  const c = active();
  return Date.now() - launchedAt < QUIET_RELOAD_MS
    && !el.input.value.trim()
    && !c?.streaming
    && !document.querySelector('.sheet.open:not(.todo-sheet), [role="dialog"]:not([hidden])');
}

function onShellUpdated() {
  if (updateReady) return;
  updateReady = true;
  if (canReloadQuietly()) { location.reload(); return; }
  const strip = $('updateStrip');
  if (strip) strip.hidden = false;
  else location.reload();   // a page older than this script: nothing to offer it on
}

shellUpdateHandler = onShellUpdated;
if (shellUpdateSeen) onShellUpdated();
$('updateStrip')?.addEventListener('click', () => location.reload());

/*
 * Ask the browser to keep this site's storage (the shell and the device copy)
 * rather than evict it under pressure. Best effort: iOS may still say no, and
 * the answer only shows in Settings → Developer.
 */
let storagePersisted = null;
navigator.storage?.persist?.().then((ok) => { storagePersisted = ok; }).catch(() => {});

/*
 * One stream per open app: the server says when shared state moved or a turn
 * ended, and the app pulls as it always has (see lib/uistate.js `announce`).
 * The 30-second poll stays as the fallback. iOS drops the stream in the
 * background; coming back to the foreground reopens it.
 */
let syncEs = null;

function openSyncStream() {
  if (typeof EventSource === 'undefined') return;
  if (syncEs && syncEs.readyState !== EventSource.CLOSED) return;
  syncEs = new EventSource('/api/sync-events');
  syncEs.addEventListener('rev', () => pullSync());
  syncEs.addEventListener('turn', (e) => {
    let d;
    try { d = JSON.parse(e.data); } catch { return; }
    fetchInbox();
    if (d.type !== 'done') return;
    refreshSessions();
    // A chat open on this device finished a turn elsewhere: bring it up to date.
    const c = convs.get(d.id);
    if (c && (c === active() || tabs.some((t) => t.key === d.id))) freshen(c, { force: true });
  });
}

function syncLive() {
  return Boolean(syncEs && syncEs.readyState === EventSource.OPEN);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  openSyncStream();
  navigator.serviceWorker?.controller?.postMessage({ type: 'check' });   // a new build since it was last on screen?
});

const autocomplete = initAutocomplete({ input: el.input, api, loadSlashCommands, onChange: () => { autoGrow(); updateSendEnabled(); } });

/* ---------------- sign-in ---------------- */

/*
 * Only the password provider has a sign-in screen. Under Tailscale or
 * Cloudflare Access the proxy has already authenticated the user, and a
 * refusal is shown as an error explaining which route in to use.
 */
function showSignIn() {
  const box = $('signin');
  if (!box.hidden) return;
  box.hidden = false;
  $('signinPassword').focus();
}

$('signinForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = $('signinBtn');
  const err = $('signinErr');
  btn.disabled = true;
  err.textContent = '';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('signinPassword').value }),
    });
    if (!res.ok) {
      let msg = `${res.status}`;
      try { msg = (await res.json()).error ?? msg; } catch { /* non-json */ }
      throw new Error(msg);
    }
    location.reload();
  } catch (e) {
    err.textContent = e.message;
    $('signinPassword').select();
  } finally {
    btn.disabled = false;
  }
});

$('signOutBtn').addEventListener('click', async () => {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
  } finally {
    location.reload();
  }
});

async function start() {
  loadPanels();
  applyProjectsSetting(projectsCfg);   // the device's last known value, until the server answers
  syncViewSeg();
  try {
    const res = await fetch('/api/auth/state');
    authState = await res.json();
  } catch {
    authState = null;   // server unreachable: boot() will say so
  }
  $('signOutField').hidden = !authState?.canSignIn;
  if (authState?.canSignIn && !authState.authenticated) {
    showSignIn();
    return;
  }
  boot();
}

start();


/* ---------------- installation health ---------------- */

/*
 * `/doctor` is terminal-only — the CLI lists it under `terminal_slash_commands`
 * and refuses to run without a TTY. The standalone `claude doctor` subcommand
 * has no such restriction, so the server shells out to that instead.
 */
$('doctorBtn').addEventListener('click', async () => {
  const btn = $('doctorBtn');
  const out = $('doctor');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  out.innerHTML = '';
  try {
    const d = await api('/api/doctor');
    if (!d.ok) {
      out.innerHTML = `<div class="doctor-err">${escapeHtml(d.error ?? 'Check failed')}</div>`;
    } else {
      const head = d.warnings.length
        ? `<div class="doctor-warn">${d.warnings.map((w) => escapeHtml(w)).join('<br>')}</div>`
        : '<div class="doctor-ok">No problems found.</div>';
      out.innerHTML = `${head}<pre class="doctor-out">${escapeHtml(d.lines.join('\n'))}</pre>`;
    }
  } catch (err) {
    out.innerHTML = `<div class="doctor-err">${escapeHtml(err.message)}</div>`;
  }
  btn.disabled = false;
  btn.textContent = 'Run check';
});


/* ---------------- run as a named agent ---------------- */

/*
 * `system/init` reports the agent definitions this install has. Selecting one
 * starts new conversations under it, so a scheduled agent can be talked to
 * directly from the phone rather than only read after the fact.
 */
function refreshAgentOptions() {
  const sel = $('agentSel');
  const names = state.initInfo?.agents;
  if (!sel || !Array.isArray(names)) return;
  const chosen = state.runAgent ?? '';
  sel.innerHTML = '<option value="">Default (general Claude Code)</option>'
    + names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
  sel.value = chosen;
}

$('agentSel').addEventListener('change', (e) => {
  state.runAgent = e.target.value || null;
  savePrefs();
});

/* ---------------- branch a chat ---------------- */

$('forkBtn').addEventListener('click', async () => {
  const c = active();
  const btn = $('forkBtn');
  const lab = btn.querySelector('b') ?? btn;
  if (!c?.sessionId) { showError('Send a message first — there is nothing to branch yet.'); return; }
  btn.disabled = true;
  lab.textContent = 'Branching…';
  try {
    const { sessionId } = await api('/api/sessions/fork', {
      method: 'POST',
      body: JSON.stringify({ sessionId: c.sessionId }),
    });
    await refreshSessions();
    await openSession(sessionId);
    setCtxPop(false);
  } catch (err) {
    showError(err.message);
  }
  btn.disabled = false;
  lab.textContent = 'Branch this chat';
});


/* ---------------- reading font ---------------- */

/*
 * The typeface is a token, not a hard-coded stack, so a theme can swap it.
 * Applied to <html> before
 * first paint elsewhere in this file, so there is no flash of the old face.
 */
const FONT_KEY = 'aaa.readingFont';

function applyFont(name) {
  document.documentElement.dataset.font = name || 'literata';
}

function loadFont() {
  try {
    return localStorage.getItem(FONT_KEY) || 'literata';
  } catch {
    return 'literata';
  }
}

$('fontSel').value = loadFont();
$('fontSel').addEventListener('change', (e) => {
  const name = e.target.value;
  applyFont(name);
  try { localStorage.setItem(FONT_KEY, name); } catch { /* private mode */ }
  pushPrefs({ readingFont: name });
});


/* ---------------- push notifications ---------------- */

/*
 * iOS 16.4+ only, and only for a PWA installed to the Home Screen. Permission
 * must be requested from a real tap — never on load — because Safari gives one
 * chance: a denial can only be undone by removing and re-adding the app.
 */
function urlBase64ToUint8Array(base64) {
  const padded = `${base64}${'='.repeat((4 - (base64.length % 4)) % 4)}`
    .replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window
  && 'Notification' in window;

async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

/*
 * Re-send this device's subscription once per app launch. The server keys
 * subscriptions by device, so this is what retires the token a
 * reinstall left behind, and what tags entries registered before device keys
 * existed. Idempotent server-side; failures are ignored because the existing
 * registration still works.
 */
let reRegistered = false;
function reRegisterOnce(sub) {
  if (reRegistered) return;
  reRegistered = true;
  api('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: sub.toJSON(), deviceId: deviceId() }),
  }).then(() => refreshDevices()).catch(() => {});
}

async function refreshPushState() {
  const state = $('pushState');
  const btn = $('pushBtn');
  const test = $('pushTestBtn');
  if (!pushSupported()) {
    state.textContent = 'Not supported on this browser. On iPhone, add the app to your '
      + 'Home Screen and open it from there.';
    $('notifySummary').textContent = 'Unavailable';
    btn.disabled = true;
    return;
  }
  if (Notification.permission === 'denied') {
    state.textContent = 'Blocked. iOS only asks once — remove the app from your Home '
      + 'Screen and add it again to be asked afresh.';
    $('notifySummary').textContent = 'Blocked';
    btn.disabled = true;
    return;
  }
  const sub = await currentSubscription();
  if (sub && Notification.permission === 'granted') reRegisterOnce(sub);
  state.textContent = sub ? 'On for this device.' : 'Off.';
  $('notifySummary').textContent = sub ? 'On' : 'Off';
  btn.textContent = sub ? 'Turn off' : 'Enable';
  btn.disabled = false;
  test.hidden = !sub;
  $('pushPrefs').hidden = !sub;
  if (sub) await loadPushPrefs();
}

/*
 * Preferences are server-side, because the server decides whether to send. A
 * client-side mute would let the push go out and still display — iOS shows
 * every delivered message.
 */
async function loadPushPrefs() {
  try {
    const p = await api('/api/push/prefs');
    for (const box of document.querySelectorAll('[data-ntype]')) {
      box.checked = p.types?.[box.dataset.ntype] !== false;
    }
    $('quietOn').checked = Boolean(p.quietHours?.enabled);
    $('quietStart').value = p.quietHours?.start ?? '22:00';
    $('quietEnd').value = p.quietHours?.end ?? '07:00';
    $('quietTimes').hidden = !$('quietOn').checked;
    await refreshDevices();
    $('muteSel').value = p.muted ? (p.mutedUntil > Date.now() + 365 * 86400000 ? 'forever' : '') : '';
    $('muteNote').textContent = p.muted
      ? (p.mutedUntil > Date.now() + 365 * 86400000
        ? 'Muted until you turn it back on.'
        : `Muted until ${new Date(p.mutedUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`)
      : '';
  } catch { /* leave the controls as they are */ }
}

async function savePushPrefs(patch) {
  try {
    const p = await api('/api/push/prefs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    $('muteNote').textContent = p.muted
      ? (p.mutedUntil > Date.now() + 365 * 86400000
        ? 'Muted until you turn it back on.'
        : `Muted until ${new Date(p.mutedUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`)
      : '';
  } catch (err) {
    showError(err.message);
  }
}

for (const box of document.querySelectorAll('[data-ntype]')) {
  box.addEventListener('change', () => savePushPrefs({ types: { [box.dataset.ntype]: box.checked } }));
}

$('muteSel').addEventListener('change', (e) => {
  const v = e.target.value;
  savePushPrefs({
    mutedUntil: v === '' ? null : v === 'forever' ? 'forever' : Date.now() + Number(v) * 3600000,
  });
});

$('quietOn').addEventListener('change', (e) => {
  $('quietTimes').hidden = !e.target.checked;
  savePushPrefs({ quietHours: { enabled: e.target.checked } });
});

for (const id of ['quietStart', 'quietEnd']) {
  $(id).addEventListener('change', () => savePushPrefs({
    quietHours: { start: $('quietStart').value, end: $('quietEnd').value },
  }));
}

$('pushBtn').addEventListener('click', async () => {
  const btn = $('pushBtn');
  btn.disabled = true;
  try {
    const existing = await currentSubscription();
    if (existing) {
      await api('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: existing.endpoint }),
      });
      await existing.unsubscribe();
    } else {
      // Must happen inside the tap handler; deferring past an await chain that
      // yields to the event loop can lose the user-gesture context on Safari.
      const granted = await Notification.requestPermission();
      if (granted !== 'granted') { await refreshPushState(); return; }
      const { key } = await api('/api/push/key');
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,        // iOS requires this; silent push is refused
        applicationServerKey: urlBase64ToUint8Array(key),
      });
      await api('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON(), deviceId: deviceId() }),
      });
    }
  } catch (err) {
    showError(err.message);
  }
  await refreshPushState();
});

$('pushTestBtn').addEventListener('click', async () => {
  const btn = $('pushTestBtn');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const r = await api('/api/push/test', { method: 'POST' });
    showError(r.sent ? `Sent to ${r.sent} device${r.sent === 1 ? '' : 's'}.` : 'No devices registered.',
      r.sent ? 'ok' : 'warn');
  } catch (err) {
    showError(err.message);
  }
  btn.disabled = false;
  btn.textContent = 'Send test';
});

refreshPushState();


/* ---------------- handover to a fresh chat ---------------- */

/*
 * Runs a summarising turn in the *current* chat — only it holds the context —
 * then opens a new conversation with that text waiting in the composer,
 * unsent. Reading it before committing matters: a handover that quietly omits
 * a decision is worse than no handover, and you cannot tell after the fact.
 */
async function requestHandover(c) {
  const run = await api('/api/chat/handover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: c.sessionId }),
  });
  const text = await collectRun(run.runId);
  if (!text) throw new Error('The handover came back empty.');
  return text;
}

async function saveHandover(btn) {
  const c = active();
  if (!c?.sessionId) return;
  const lab = btn.querySelector('b') ?? btn;   // the popover's buttons carry a sub-line
  const label = lab.textContent;
  btn.disabled = true;
  lab.textContent = 'Saving…';
  try {
    const text = await requestHandover(c);
    const { path: saved } = await api('/api/chat/handover/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, sessionId: c.sessionId, title: c.title }),
    });
    showError(`Saved to ${saved}`, 'ok');
  } catch (err) {
    showError(err.message);
  }
  btn.disabled = false;
  lab.textContent = label;
}

$('saveCtxBtn').addEventListener('click', () => saveHandover($('saveCtxBtn')));
$('handoverBtn').addEventListener('click', () => openContinue({ from: active()?.sessionId, project: active()?.projectId }));
$('icSave').addEventListener('click', () => saveHandover($('icSave')));
$('icContinue').addEventListener('click', () => openContinue({ from: active()?.sessionId, project: active()?.projectId }));

/**
 * Read one run to completion and return its final text.
 *
 * Its own EventSource rather than the conversation's: this turn's output goes
 * to the composer, not into the transcript the user is looking at.
 */
function collectRun(runId) {
  return new Promise((resolve, reject) => {
    const es = new EventSource(`/api/chat/stream?id=${encodeURIComponent(runId)}`);
    let text = '';
    const finish = (fn, arg) => { es.close(); fn(arg); };
    es.addEventListener('claude', (e) => {
      try {
        const o = JSON.parse(e.data);
        if (o.type === 'result' && typeof o.result === 'string') text = o.result;
      } catch { /* ignore malformed */ }
    });
    es.addEventListener('done', () => finish(resolve, text));
    es.addEventListener('fatal', (e) => {
      let message = 'Handover failed';
      try { message = JSON.parse(e.data).message; } catch { /* ignore */ }
      finish(reject, new Error(message));
    });
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) finish(resolve, text); };
  });
}


/* ---------------- projects setting ---------------- */

function projectsOn() {
  return projectsCfg?.enabled === true;
}

/** A chat list entry as Projects-off shows it: no project, part or chain. */
function withoutProject(s) {
  return s.project == null ? s : { ...s, project: null, part: null, side: false, prevSession: null };
}

/**
 * Adopt the server's Projects setting (from /api/status or the sync pull).
 * Turning off hides the Projects view, tags and menu items; nothing on disk
 * or in chat metadata changes, so turning on brings them all back.
 */
function applyProjectsSetting(cfg) {
  if (!cfg || typeof cfg !== 'object') { paintProjectsSettings(); return; }
  const was = projectsOn();
  const changed = JSON.stringify(cfg) !== JSON.stringify(projectsCfg);
  projectsCfg = cfg;
  try { localStorage.setItem('aaa.projects', JSON.stringify(cfg)); } catch { /* private mode */ }
  const on = projectsOn();
  const btn = el.viewSeg.querySelector('[data-view="projects"]');
  if (btn) btn.hidden = !on;
  paintProjectsSettings();
  if (!changed) return;
  proj.data = null;
  listSig = '';
  if (!on) {
    if (state.view === 'projects') state.view = 'chats';
    for (const c of convs.values()) { c.projectId = null; c.part = null; c.side = false; }
    if (!el.projPage.hidden && el.projPage.dataset.mode === 'project') closeProjectPage();
  }
  if (was !== on) {
    syncViewSeg();
    refreshSessions();
    paintFolder();
  }
}

/** Settings → Projects: the switch, and the two folder names while turning on. */
function paintProjectsSettings() {
  const sw = $('projSwitch');
  if (!sw) return;
  const cfg = projectsCfg ?? { enabled: false, dir: 'projects', archiveDir: 'projects-archive' };
  const setupOpen = !$('projSetup').hidden;
  sw.checked = cfg.enabled || setupOpen;
  sw.disabled = Boolean(cfg.locked);
  if (!setupOpen) {
    $('projDirIn').value = cfg.dir ?? 'projects';
    $('projArchIn').value = cfg.archiveDir ?? 'projects-archive';
  }
  const foot = $('projFoot');
  if (cfg.locked) {
    foot.innerHTML = `Set by the server's configuration (<code>AAA_PROJECTS_DIR</code>). Projects live in <code>${
      escapeHtml(cfg.dir)}/</code>, archived ones in <code>${escapeHtml(cfg.archiveDir)}/</code>.`;
  } else if (cfg.enabled) {
    foot.innerHTML = `Each folder in <code>${escapeHtml(cfg.dir)}/</code> is a project, and its <code>CLAUDE.md</code> is the brief. `
      + `Move a finished one to <code>${escapeHtml(cfg.archiveDir)}/</code>. Turning this off hides Projects; the folders `
      + 'and which chats belong where are kept.';
  } else if (setupOpen) {
    foot.textContent = 'Both folders are created in your workspace if they don\'t exist. Existing folders are used as they are.';
  } else {
    foot.textContent = 'Group chats into projects: a chain of chats about one piece of work, each project a folder in '
      + 'your workspace with a CLAUDE.md brief. Turning this on creates the folders.';
  }
}

async function postProjectsSetup(body) {
  const { projects } = await api('/api/projects/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  applyProjectsSetting(projects);
  if (state.status) state.status.projects = projects;
  return projects;
}

$('projSwitch').addEventListener('change', async (e) => {
  const sw = e.target;
  $('projSetupErr').textContent = '';
  if (sw.checked) {
    // On: ask for the folder names first. Nothing changes until "Create".
    $('projSetup').hidden = false;
    paintProjectsSettings();
    $('projDirIn').focus();
    return;
  }
  if (!$('projSetup').hidden) {   // cancelled before creating
    $('projSetup').hidden = true;
    paintProjectsSettings();
    return;
  }
  sw.disabled = true;
  try {
    await postProjectsSetup({ enabled: false });
  } catch (err) {
    showError(err.message);
    sw.checked = true;
  } finally {
    sw.disabled = Boolean(projectsCfg?.locked);
  }
});

$('projCreateBtn').addEventListener('click', async () => {
  const btn = $('projCreateBtn');
  const err = $('projSetupErr');
  err.textContent = '';
  btn.disabled = true;
  try {
    const cfg = await postProjectsSetup({
      enabled: true, dir: $('projDirIn').value.trim(), archiveDir: $('projArchIn').value.trim(),
    });
    $('projSetup').hidden = true;
    paintProjectsSettings();
    showError(`Projects is on. Add a folder to ${cfg.dir}/ to start a project.`, 'ok');
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- projects (v70) ---------------- */

/*
 * A project is a folder in the projects folder and the chain of chats about it. The
 * server owns the list (lib/projects.js); membership is chat metadata, so the
 * chat list (`sessionCache`) is what says which chats are in which project.
 * Chats join by being started here, by continuing from a chat already in, or
 * by accepting an "Add to X?" suggestion from the folder they work in.
 */

/** Fetch the project list, sharing one request between concurrent callers. */
function loadProjects() {
  if (!proj.inflight) {
    proj.inflight = api('/api/projects')
      .then((d) => { proj.data = d; store.set('projects', d); return d; })
      .finally(() => { proj.inflight = null; });
  }
  return proj.inflight;
}

function projectById(id) {
  return proj.data?.projects.find((p) => p.id === id) ?? null;
}

/** Display name; the folder, prettified, until the list has loaded. */
function projectName(id) {
  if (!id) return '';
  return projectById(id)?.name ?? (id.replace(/^\d\d--/, '').replace(/-+/g, ' ') || id);
}

/** "Garden Planner — Seasonal Notes" -> "Garden Planner", for tight spaces. */
function shortName(name) {
  return String(name).split(/\s+[—–]\s+/)[0];
}

function applyProjectFields(c, s) {
  c.projectId = s.project ?? null;
  c.part = s.part ?? null;
  c.side = Boolean(s.side);
}

/** The open conversation for a session id, if it is loaded. */
function convFor(id) {
  if (convs.has(id)) return convs.get(id);
  for (const c of convs.values()) if (c.sessionId === id) return c;
  return null;
}

function openChatById(id) {
  closeProjectPage();
  if (convFor(id)) { closeDrawer(); switchTo(convFor(id).key); } else openSession(id);
}

/** A project's chats from the chat list: parts newest first, then one-off (`side`) chats. */
function projectChats(id, sessions = sessionCache) {
  const chats = sessions.filter((s) => s.project === id && !s.agent && !s.archived);
  const byPart = (a, b) => (b.part ?? 0) - (a.part ?? 0) || new Date(b.lastModified) - new Date(a.lastModified);
  return { parts: chats.filter((s) => !s.side).sort(byPart), sides: chats.filter((s) => s.side).sort(byPart), all: chats };
}

/** The most urgent live state across a project's chats. */
function projectStatus(chats) {
  const rank = { waiting: 0, working: 1, agent: 2, unread: 3 };
  let best = null;
  for (const s of chats) {
    const st = tabStatus(convFor(s.id));
    if (st in rank && (!best || rank[st] < rank[best.st])) best = { st, s };
  }
  return best;
}

const PROJECT_CHIP = { waiting: 'Answer', working: 'Working', agent: 'Working', unread: 'New reply' };

/*
 * v97: a project's status, the brief's `**Status:**` line (lib/projects.js
 * readStatus). The five states common project trackers use.
 */
const PROJECT_STATES = [
  ['on-track', 'On track'], ['at-risk', 'At risk'], ['off-track', 'Off track'],
  ['on-hold', 'On hold'], ['complete', 'Complete'],
];
const stateLabel = (state) => PROJECT_STATES.find(([s]) => s === state)?.[1] ?? null;

function stateChipHtml(status) {
  const label = stateLabel(status?.state);
  return label ? `<span class="pj-state ${status.state}">${escapeHtml(label)}</span>` : '';
}

function chainLabel(s) {
  return s.side ? 'One-off' : `Part ${s.part ?? '?'}`;
}

function projectCardHtml(p, chats, { drag = false } = {}) {
  const { parts, sides, all } = chats;
  const hot = projectStatus(all);
  const latest = parts[0];
  const where = [p.codeFolders[0] ?? p.path, latest ? `Part ${latest.part}` : null].filter(Boolean).join(' · ');
  const todos = all.reduce((n, s) => Math.max(n, s.openTodos ?? 0), 0);   // v76: one shared list, not a sum
  const when = all.reduce((m, s) => (s.lastModified > m ? s.lastModified : m), '');
  const latestSaid = latest ? ((convFor(latest.id) && lastSaid(convFor(latest.id))) || latest.lastLine || '') : '';
  const needs = hot?.st === 'waiting'
    ? `<span class="pj-needs"><i class="cg-dot"></i>${escapeHtml(chainLabel(hot.s))} · ${escapeHtml(hot.s.title)} <b>asked you a question</b></span>`
    : latestSaid ? `<span class="pj-snip">${escapeHtml(latestSaid)}</span>` : '';
  const foot = [
    todos ? `${todos} step${todos === 1 ? '' : 's'} left` : null,
    `${parts.length} part${parts.length === 1 ? '' : 's'}${sides.length ? ` · ${sides.length} one-off` : ''}`,
    when ? relativeTime(when) : null,
  ].filter(Boolean).join(' · ');
  const om = omAttrs(all.map((s) => s.id));
  return `<div class="pj-card${hot ? ` ${hot.st}` : ''}${drag ? ' dnd' : ''}${om.cls}" data-project="${escapeHtml(p.id)}"${drag ? ` data-drag-id="${escapeHtml(p.id)}"` : ''}${om.attr}>
    ${drag ? `<span class="oc-grip" aria-hidden="true">${GRIP_ICON}</span>` : ''}
    <button class="pj-open" type="button">
      <span class="pj-top"><b class="pj-name" title="${escapeHtml(p.name)}">${OPEN_MARK}${escapeHtml(shortName(p.name))}</b>${
        hot ? `<span class="pj-chip">${PROJECT_CHIP[hot.st]}</span>` : stateChipHtml(p.status)}</span>
      <span class="pj-where">${escapeHtml(where)}</span>
      ${needs}
      <span class="pj-foot">${escapeHtml(foot)}</span>
    </button>
  </div>`;
}

function suggestionHtml(sg) {
  const p = projectById(sg.project);
  if (!p) return '';
  return `<div class="pj-suggest" data-session="${escapeHtml(sg.session)}" data-project="${escapeHtml(p.id)}"
      data-folder="${escapeHtml(sg.folder)}">
    <span class="pj-sg-text">Add to <b>${escapeHtml(shortName(p.name))}</b>?</span>
    <button class="pj-sg-btn" type="button" data-sg="add">Add</button>
    <button class="pj-sg-btn ghost" type="button" data-sg="always" title="Always add chats working in ${escapeHtml(sg.folder)}">Always</button>
    <button class="pj-sg-x" type="button" data-sg="no" aria-label="Don't suggest a project for this chat">×</button>
  </div>`;
}

const LOOSE_SHOWN = 8;

/** Drawer, Projects view: project cards, then loose chats with suggestions. */
async function renderProjectsView(sessions, q, live, pending = null) {
  let data;
  try {
    data = await (pending ?? loadProjects());
  } catch (err) {
    // The client ships from disk at once; the server routes need a restart.
    // Until then, fall back to the chat list rather than an error screen.
    if (err.status === 404) {
      state.view = 'chats';
      syncViewSeg();
      showError('Projects need a server restart. Showing chats for now.', 'ok');
      refreshSessions();
      return;
    }
    el.sessionList.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
    return;
  }
  if (state.view !== 'projects') return;   // switched away while loading

  const match = (text) => !q || String(text ?? '').toLowerCase().includes(q);
  const rows = [];
  const used = [];
  for (const p of data.projects) {
    const chats = projectChats(p.id, sessions);
    if (p.area === 'active' && chats.all.length) used.push([p, chats]);
  }
  // v95: your dragged order; a new project lands on top. Waiting/working is a
  // chip on the card and no longer sorts it (2026-10-05).
  const newest = ([, chats]) => chats.all.reduce((m, s) => (s.lastModified > m ? s.lastModified : m), '');
  used.sort((a, b) => newest(b).localeCompare(newest(a)));
  const ordered = applyOrder(uiOrders.projects, used, ([p]) => p.id);
  used.splice(0, used.length, ...ordered);

  rows.push(`<div class="list-head pj-head"><span>Projects</span>
    <button class="pj-link" type="button" data-pj="new">+ New</button></div>`);
  const shownProjects = used.filter(([p]) => match(p.name) || match(p.id));
  rows.push(shownProjects.length
    ? `<div class="tile-grid pj-grid">${shownProjects.map(([p, chats]) => projectCardHtml(p, chats, { drag: !q && shownProjects.length > 1 })).join('')}</div>`
    : `<div class="empty pj-empty">${q ? 'No projects match.' : 'No projects yet. Start one with + New, or accept an “Add to” below.'}</div>`);

  // Chats pointing at a folder that has gone from both areas: never stranded.
  for (const id of data.missing ?? []) {
    const chats = projectChats(id, sessions);
    if (chats.all.length) {
      rows.push(projectCardHtml({ id, name: projectName(id), path: `${id} (folder not found)`, codeFolders: [] }, chats));
    }
  }

  const sugg = new Map((data.suggestions ?? []).map((sg) => [sg.session, sg]));
  const loose = sessions.filter((s) => !s.project && !s.agent && !s.archived
    && (s.messageCount || live.has(s.id)) && match(s.title));
  const shown = q ? loose : loose.slice(0, LOOSE_SHOWN);
  const nSugg = loose.filter((s) => sugg.has(s.id)).length;
  rows.push(`<div class="list-head pj-head"><span>Loose chats${nSugg ? ` · <b class="pj-nsugg">${nSugg} suggested</b>` : ''}</span>
    <button class="pj-link" type="button" data-pj="all">See all</button></div>`);
  for (const s of shown) {
    rows.push(sessionRowHtml(s, live.get(s.id)));
    if (sugg.has(s.id)) rows.push(suggestionHtml(sugg.get(s.id)));
  }
  if (!shown.length) rows.push(`<div class="empty">${q ? 'No chats match.' : 'No loose chats.'}</div>`);

  const archived = data.projects.filter((p) => p.area === 'archive' && match(p.name));
  if (archived.length) {
    rows.push('<div class="list-head">Archived projects</div>');
    for (const p of archived) {
      rows.push(`<div class="pj-arch" data-project="${escapeHtml(p.id)}"><button class="pj-open" type="button">
        <b>${escapeHtml(p.name)}</b><i>${p.chats} chat${p.chats === 1 ? '' : 's'} · ${escapeHtml(projectsCfg?.archiveDir ?? 'archive')}</i></button></div>`);
    }
  }
  el.sessionList.innerHTML = rows.join('');
}

/** "Add" / "Always" / "×" on a suggestion. */
async function answerSuggestion(box, how) {
  const { session, project, folder } = box.dataset;
  box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    if (how === 'always') {
      await api('/api/projects/mappings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder, project }),
      });
      showError(`Chats working in ${folder} now join ${projectName(project)} by themselves.`, 'ok');
    } else {
      await api(`/api/sessions/${encodeURIComponent(session)}/meta`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(how === 'add' ? { project } : { loose: true }),
      });
    }
  } catch (err) {
    showError(err.message);
  }
  await refreshSessions();
  if (proj.open) paintProjectPage();
}

/* ---- Inbox (v74) ---- */

/*
 * Everything waiting on you, in one place: prompts from any live chat
 * (questions, permission requests, plans), answered right here with the same
 * card as in the chat; and unread replies — chats whose transcript changed
 * after you last had them on screen, on any device (sync.seen, stamped by the
 * server's clock; see lib/uistate.js).
 */

function adoptSeen(seen) {
  const before = sync.seen;
  sync.seen = seen;
  // Seen on another device: drop this device's own "new reply" flag too.
  for (const c of convs.values()) {
    if (c.unread && c.sessionId && seen.at[c.sessionId] && seen.at[c.sessionId] !== before?.at?.[c.sessionId]) c.unread = false;
  }
  paintInboxBadge();
}


/** This chat is on screen: tell every device (debounced, batched). */
function markSeen(c) {
  if (!c?.sessionId || document.visibilityState !== 'visible') return;
  seenQueue.add(c.sessionId);
  clearTimeout(seenTimer);
  seenTimer = setTimeout(() => {
    const ids = [...seenQueue];
    seenQueue = new Set();
    if (ids.length && sync.ready) putUiState({ seen: { ids } });
  }, 600);
}

/** Changed since it was last on screen, here or on another device. */
function isUnread(s, c = convFor(s.id)) {
  if (c?.unread) return true;
  if (!sync.seen || s.agent || s.archived || !s.lastModified) return false;
  if (c && c === active() && document.visibilityState === 'visible') return false;
  if (c && (c.streaming || runStatus(c) === 'working')) return false;   // still going, not a reply yet
  const seenAt = Date.parse(sync.seen.at[s.id] ?? sync.seen.floor);
  return Date.parse(s.lastModified) > seenAt + SEEN_SLACK_MS;
}

function unreadChats(sessions = sessionCache) {
  // A chat waiting on a prompt is listed once, as the prompt.
  const asking = new Set(inbox.items.map((it) => it.sessionId));
  return sessions.filter((s) => (s.messageCount || convFor(s.id)) && !asking.has(s.id) && isUnread(s))
    .sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
}

function inboxCount() {
  return inbox.items.length + inbox.decisions.length + unreadChats().length;
}

function paintInboxBadge() {
  const n = inboxCount();
  const seg = el.viewSeg.querySelector('[data-view="inbox"]');
  const ask = inbox.items.length || inbox.decisions.length;
  if (seg) seg.innerHTML = `Inbox${n ? ` <i class="seg-count${ask ? ' ask' : ''}">${n}</i>` : ''}`;
  el.menuBtn.classList.toggle('badged', n > 0);
  $('listBtn')?.classList.toggle('badged', n > 0);
}

function scheduleInbox() {
  clearTimeout(inbox.timer);
  inbox.timer = setTimeout(() => fetchInbox(), 300);
}

/** Pending prompts across all chats. Keeps each card's picks and notes across refreshes. */
function fetchInbox({ paint = true } = {}) {
  if (inbox.inflight) return inbox.inflight;
  inbox.inflight = api('/api/inbox').then((data) => {
    store.set('inbox', data);   // v99: the device copy, so the Inbox paints at launch too
    adoptInbox(data, { paint });
  }).catch(() => { /* older server (no /api/inbox) or offline: leave the last list */ })
    .finally(() => { inbox.inflight = null; });
  return inbox.inflight;
}

function adoptInbox({ items = [], decisions } = {}, { paint = true } = {}) {
  inbox.decisions = Array.isArray(decisions) ? decisions : [];   // v98
  const next = new Map();
  for (const it of items) {
    const kept = inbox.msgs.get(it.requestId);
    next.set(it.requestId, kept && !kept.decision ? kept : {
      role: 'permission', text: '', tools: [], requestId: it.requestId, toolName: it.toolName,
      input: it.input, question: it.question ?? null, questions: Array.isArray(it.questions) ? it.questions : null,
      picks: [], plan: typeof it.plan === 'string' ? it.plan : null, decision: null, answer: '',
      sessionId: it.sessionId, createdAt: it.createdAt,
    });
  }
  inbox.items = items;
  inbox.msgs = next;
  paintInboxBadge();
  if (paint && state.view === 'inbox' && !el.sessionList.querySelector('.perm-feedback:focus')) paintSessions(sessionCache);
  // v98: a decision answered or added elsewhere shows in the open pane too.
  const c = active();
  if (c?.todos && todoSheetOpen() && !c.todoChain && !el.todoSheet.querySelector('.dec-own-input:focus')) {
    const lid = c.todos.list?.id;
    const here = inbox.decisions.filter((d) => d.list === lid).map((d) => d.id).sort().join();
    const shown = decisionsOf(c).filter((d) => !d.decided).map((d) => d.id).sort().join();
    if (here !== shown) loadTodos(c).then(renderTodoSheet).catch(() => {});
  }
}

function inboxCardHtml(msg, { drag = false } = {}) {
  const s = sessionCache.find((x) => x.id === msg.sessionId);
  const c = convFor(msg.sessionId);
  const title = s?.title ?? c?.title ?? 'Chat';
  const where = s?.project
    ? projTagHtml(s.project, chainLabel(s))
    : '';
  const kind = msg.question ? 'Question' : typeof msg.plan === 'string' ? 'Plan to approve' : 'Permission';
  const om = omAttrs(msg.sessionId);
  return `<div class="ib-card${om.cls}" data-req="${escapeHtml(msg.requestId)}" data-id="${escapeHtml(msg.sessionId)}"${drag ? ` data-drag-id="${escapeHtml(msg.requestId)}"` : ''}${om.attr}>
    <div class="ib-head">${drag ? `<span class="oc-grip" aria-hidden="true">${GRIP_ICON}</span>` : ''}
      <span class="ib-kind">${kind}</span>
      <b class="ib-title">${OPEN_MARK}${escapeHtml(title)}</b>
      <button class="ib-open" type="button" data-ib-open="${escapeHtml(msg.sessionId)}">Open chat</button>
    </div>
    ${where ? `<div class="s-sub ib-where">${where}<span>${escapeHtml(relativeTime(new Date(msg.createdAt).toISOString()))}</span></div>` : ''}
    <div class="msg permission ib-msg">${permissionHtml(msg)}</div>
  </div>`;
}

/** v98: an open decision in the Inbox — the pane's card, under the chat it came from. */
function inboxDecisionHtml(d) {
  const s = d.from ? sessionCache.find((x) => x.id === d.from) : null;
  const target = s?.id ?? latestChatOfProject(d.project);
  const title = s?.title ?? (d.project ? shortName(projectName(d.project)) : 'Chat');
  const where = d.project ? projTagHtml(d.project, s ? chainLabel(s) : '') : '';
  const om = omAttrs(target);
  return `<div class="ib-card ib-dec${om.cls}" data-dec="${escapeHtml(d.id)}"${om.attr}>
    <div class="ib-head"><span class="ib-kind">Decision</span>
      <b class="ib-title">${OPEN_MARK}${escapeHtml(title)}</b>
      ${target ? `<button class="ib-open" type="button" data-ib-open="${escapeHtml(target)}">Open chat</button>` : ''}
    </div>
    ${where ? `<div class="s-sub ib-where">${where}</div>` : ''}
    <div class="ib-msg">${decisionCardHtml(d, d.list, { kicker: false })}</div>
  </div>`;
}

/** The most recent chat in a project, for a decision whose own chat is gone. */
function latestChatOfProject(pid) {
  if (!pid) return null;
  const chats = sessionCache.filter((x) => x.project === pid && !x.agent && !x.archived);
  chats.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
  return chats[0]?.id ?? null;
}

function renderInboxView(sessions, q, live) {
  const match = (text) => !q || String(text ?? '').toLowerCase().includes(q);
  const titleOf = (id) => sessions.find((s) => s.id === id)?.title ?? convFor(id)?.title ?? '';
  // v95: each section keeps the order you drag it into; new items land on top.
  const asks = applyOrder(uiOrders['inbox-asks'], [...inbox.msgs.values()].filter((m) => match(titleOf(m.sessionId))), (m) => m.requestId);
  const unread = applyOrder(uiOrders['inbox-unread'], unreadChats(sessions).filter((s) => match(s.title)), (s) => s.id);
  const rows = [];
  if (asks.length) {
    rows.push(`<div class="list-head ib-headline">Waiting on you · ${asks.length}</div>`);
    rows.push(`<div class="ib-asks">${asks.map((m) => inboxCardHtml(m, { drag: !q && asks.length > 1 })).join('')}</div>`);
  }
  // v98: open decisions, newest list order as the file keeps it.
  const decs = inbox.decisions.filter((d) => match(d.question) || match(titleOf(d.from)) || match(d.project));
  if (decs.length) {
    rows.push(`<div class="list-head ib-headline">Decisions · ${decs.length}</div>`);
    rows.push(`<div class="ib-decs">${decs.map(inboxDecisionHtml).join('')}</div>`);
  }
  if (unread.length) {
    rows.push(`<div class="list-head ib-headline">Unread replies · ${unread.length}
      <button class="pj-link ib-clear" type="button" data-ib-clear="1">Mark all read</button></div>`);
    rows.push(`<div class="ib-unread">${unread.map((s) => sessionRowHtml(s, live.get(s.id), { drag: !q && unread.length > 1 })).join('')}</div>`);
  }
  el.sessionList.innerHTML = rows.length ? rows.join('')
    : `<div class="empty ib-empty">${q ? 'Nothing matches.' : 'Nothing waiting on you.'}</div>`;
}

el.sessionList.addEventListener('click', async (e) => {
  if (state.view !== 'inbox') return;
  const openBtn = e.target.closest('[data-ib-open]');
  if (openBtn) { openChatById(openBtn.dataset.ibOpen); closeDrawer(); return; }
  if (e.target.closest('[data-ib-clear]')) {
    const ids = unreadChats().map((s) => s.id);
    for (const id of ids) { const c = convFor(id); if (c) c.unread = false; }
    if (ids.length) await putUiState({ seen: { ids } });
    paintSessions(sessionCache);
    return;
  }
  // v98: decision cards answer through the list endpoint.
  if (e.target.closest('.dec-card')) {
    await decisionClick(e, () => paintSessions(sessionCache));
    return;
  }
  const permBtn = e.target.closest('.perm-btn, .perm-opt');
  const card = permBtn?.closest('.ib-card');
  if (!card) return;
  const msg = inbox.msgs.get(card.dataset.req);
  if (!msg) return;
  const node = card.querySelector('.ib-msg');
  await permAction(permBtn, {
    msg, node, sessionId: msg.sessionId,
    repaint: () => { node.innerHTML = permissionHtml(msg); },
    // "In my own words": the reply is typed in the chat itself.
    ownWords: () => { openChatById(msg.sessionId); closeDrawer(); el.input.focus(); },
  });
  if (msg.decision) {
    // Answered: let the card show the outcome for a moment, then drop it.
    setTimeout(() => { inbox.msgs.delete(msg.requestId); fetchInbox(); }, 1200);
  }
});

// Plan notes typed in an Inbox card survive a repaint.
el.sessionList.addEventListener('input', (e) => {
  if (!e.target.classList?.contains('perm-feedback')) return;
  const msg = inbox.msgs.get(e.target.closest('.ib-card')?.dataset.req);
  if (msg) msg.feedback = e.target.value;
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  fetchInbox();
  markSeen(active());
});

/* ---- drag to reorder a vertical list (v73) ---- */

/*
 * Shared by the project chain and the Open chats list. Same conventions as the
 * old tab strip: a grip drags at once; on touch, holding a row for 350 ms also
 * drags it, so a quick swipe still scrolls; the click that ends a drag is
 * swallowed. Listeners sit on a stable parent because the lists themselves are
 * re-rendered; a repaint mid-drag is deferred (dragBusy) and run on release.
 */

function dragBusy(host) {
  return Boolean(listDrag?.active && listDrag.host === host);
}

function scrollParent(node) {
  for (let n = node.parentElement; n; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
  }
  return null;
}

function dragList(host, { item, onDrop, onSettle }) {
  host.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || listDrag) return;
    const row = e.target.closest(item);
    if (!row || !host.contains(row)) return;
    const grip = Boolean(e.target.closest('.pp-grip, .oc-grip'));
    const touch = e.pointerType !== 'mouse';
    // v95: a mouse (or iPad trackpad, which reports as one) may also drag a
    // tile from anywhere once it has moved 5px; lists still need the grip, so
    // a click or text selection there stays what it was.
    const tile = row.matches('.cg-card, .pj-card');
    if (!grip && !touch && !tile) return;
    if (!grip && e.target.closest('.oc-close, .cg-close, .row-menu, .pp-more, .perm-btn, .perm-opt, textarea, input')) return;
    if (grip) {
      // v95, the iPad fix (inference): claim the pointer at once, as the Steps
      // grip does — the one drag confirmed on a real iPad. Without it the
      // system's own long-press and scroll handling could take the touch first.
      e.preventDefault();
      try { row.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    }
    const scroller = scrollParent(row);
    listDrag = { host, row, item, onDrop, onSettle, id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY,
      grip, mouse: !touch, active: false, timer: null, scroller, scroll0: scroller?.scrollTop ?? 0, line: null, raf: null,
      before: null, grid: false };
    if (!grip && touch) listDrag.timer = setTimeout(startListDrag, DRAG_HOLD_MS);
  });
  host.addEventListener('pointermove', (e) => {
    const d = listDrag;
    if (!d || d.host !== host || e.pointerId !== d.id) return;
    d.x = e.clientX;
    d.y = e.clientY;
    if (!d.active) {
      const moved = Math.hypot(e.clientX - d.x0, e.clientY - d.y0);
      if (d.grip) { if (moved > 3) startListDrag(); return; }
      if (d.mouse) { if (moved > 5) startListDrag(); return; }
      if (moved > DRAG_SLOP_PX) cancelListDrag();   // a scroll, not a hold
      return;
    }
    moveListDrag();
  });
  // Once dragging, the page must not scroll under the finger (Safari needs non-passive).
  host.addEventListener('touchmove', (e) => { if (listDrag?.active && listDrag.host === host) e.preventDefault(); }, { passive: false });
  host.addEventListener('contextmenu', (e) => { if (listDrag?.host === host) e.preventDefault(); });
  host.addEventListener('pointerup', (e) => { if (listDrag?.host === host && e.pointerId === listDrag.id) finishListDrag(); });
  host.addEventListener('pointercancel', () => { if (listDrag?.host === host) cancelListDrag(); });
  host.addEventListener('click', (e) => {
    if (!dragJustEnded) return;
    e.stopPropagation();
    e.preventDefault();
  }, true);
}

function siblingsOf(d) {
  return [...d.row.parentElement.children].filter((n) => n !== d.row && n.matches(d.item));
}

function startListDrag() {
  const d = listDrag;
  if (!d || d.active) return;
  d.active = true;
  // v95: tiles side by side (any sibling on the same row) drop by position in
  // reading order; a single column drops by vertical midpoint as before.
  const top = d.row.getBoundingClientRect().top;
  d.grid = siblingsOf(d).some((n) => Math.abs(n.getBoundingClientRect().top - top) < 2);
  d.row.classList.add('drag-src');
  d.host.classList.add('drag-list', 'reordering');
  try { d.row.setPointerCapture(d.id); } catch { /* pointer already gone */ }
  d.line = document.createElement('div');
  d.line.className = 'drop-line';
  navigator.vibrate?.(10);
  moveListDrag();
  // Auto-scroll near the scroller's edges while the finger is held there.
  const tick = () => {
    if (listDrag !== d || !d.scroller) return;
    const r = d.scroller.getBoundingClientRect();
    const step = d.y < r.top + 40 ? -8 : d.y > r.bottom - 40 ? 8 : 0;
    if (step) { d.scroller.scrollTop += step; moveListDrag(); }
    d.raf = requestAnimationFrame(tick);
  };
  d.raf = requestAnimationFrame(tick);
}

/** Follow the pointer and mark the slot: before the first row whose midpoint is below it. */
function moveListDrag() {
  const d = listDrag;
  if (!d?.active) return;
  const dy = d.y - d.y0 + ((d.scroller?.scrollTop ?? 0) - d.scroll0);
  const others = siblingsOf(d);
  if (d.grid) {
    d.row.style.transform = `translate(${d.x - d.x0}px, ${dy}px)`;
    d.before = others.find((n) => {
      const r = n.getBoundingClientRect();
      return d.y < r.top || (d.y <= r.bottom && d.x < r.left + r.width / 2);
    }) ?? null;
    // A marker on the tile itself: a line element would take a grid cell and reflow.
    for (const n of others) n.classList.toggle('drop-before', n === d.before);
    others.at(-1)?.classList.toggle('drop-after', !d.before);
    return;
  }
  d.row.style.transform = `translateY(${dy}px)`;
  d.before = others.find((n) => {
    const r = n.getBoundingClientRect();
    return d.y < r.top + r.height / 2;
  }) ?? null;
  if (d.before) d.before.before(d.line);
  else (others.at(-1) ?? d.row).after(d.line);
}

function finishListDrag() {
  const d = listDrag;
  if (!d) return;
  const wasActive = d.active;
  const beforeId = d.before?.dataset.dragId ?? null;
  // The list as drawn, before the move: saved orders store the whole of it.
  const ids = [...d.row.parentElement.children].filter((n) => n.matches(d.item)).map((n) => n.dataset.dragId);
  cancelListDrag(false);
  if (!wasActive) return;
  dragJustEnded = true;
  setTimeout(() => { dragJustEnded = false; }, 0);
  Promise.resolve()
    .then(() => d.onDrop(d.row.dataset.dragId, beforeId, ids, d.row))
    .catch((err) => showError(err.message))
    .finally(() => d.onSettle?.());
}

function cancelListDrag(settle = true) {
  const d = listDrag;
  if (!d) return;
  clearTimeout(d.timer);
  cancelAnimationFrame(d.raf);
  d.row.classList.remove('drag-src');
  d.row.style.transform = '';
  d.line?.remove();
  for (const n of d.row.parentElement?.querySelectorAll('.drop-before, .drop-after') ?? []) n.classList.remove('drop-before', 'drop-after');
  d.host.classList.remove('reordering');
  listDrag = null;
  if (d.active && settle) d.onSettle?.();
}

/** `ids` with `id` moved to sit before `beforeId` (null: to the end). */
function reorderIds(ids, id, beforeId) {
  const out = ids.filter((x) => x !== id);
  const at = beforeId == null ? -1 : out.indexOf(beforeId);
  if (at === -1) out.push(id); else out.splice(at, 0, id);
  return out;
}

/* ---- the project page ---- */

async function openProjectPage(id) {
  proj.open = id;
  proj.agent = null;
  el.projPage.dataset.mode = 'project';
  projectDetailsHtml = '';
  $('ppBack').textContent = '‹ Projects';
  closeDrawer();
  closeGrid();
  el.projPage.hidden = false;
  el.ppBody.scrollTop = 0;
  syncInspectorHost();   // v100: the inspector shows this project's Steps
  paintProjectPage();
  try {
    if (!sessionCache.length) await refreshSessions();
    await loadProjects();
  } catch (err) {
    showError(err.message);
  }
  if (proj.open !== id) return;
  paintProjectPage();
  // The chat list may have named a different (newer) chat to read through.
  const h = projectHost(id);
  if (h === stepsHost()) renderTodoSheet();
  reloadHost(h);
}

function closeProjectPage() {
  proj.open = null;
  proj.agent = null;
  el.projPage.hidden = true;
  syncInspectorHost();   // v100: back to the active chat's
}

const HANDOVER_EST = 2500;   // typical handover length in tokens: an estimate, labelled as one

/** Token estimates: one decimal under 10k, so 2.6k + 2.5k doesn't read as 3k + 3k = 5k. */
function estTokens(n) {
  return n >= 1000 && n < 10_000 ? `${(n / 1000).toFixed(1)}k` : tokens(n);
}

function taskTokens(items) {
  return Math.round(items.reduce((n, t) => n + t.text.length + 6, 0) / 4);
}

function paintProjectPage() {
  const id = proj.open;
  if (!id) return;
  if (dragBusy(el.ppBody)) return;   // repainted when the drag settles
  const p = projectById(id);
  if (!p) {
    el.ppBody.innerHTML = `<div class="empty">${proj.data
      ? 'This project\'s folder was not found. Use ⋯ to link its chats to another folder, or remove the project.' : 'Loading…'}</div>`;
    return;
  }
  const { parts, sides, all } = projectChats(id);
  const latest = parts[0] ?? null;
  const next = Math.max(0, ...parts.map((s) => s.part ?? 0)) + 1;

  // v73: each action says what it does, on a second line. v79: two peers of
  // equal weight — neither is the default, so neither is filled. The most
  // recent part is marked in the chain instead of having its own button.
  const ppBtn = (act, icon, label, sub) => `<button class="pp-btn" type="button" data-pp="${act}">
      <span class="pp-btn-ico" aria-hidden="true">${icon}</span>
      <span class="pp-btn-text"><b>${escapeHtml(label)}</b><small>${escapeHtml(sub)}</small></span></button>`;
  const actions = (latest
    ? ppBtn('continue', CHAIN_ICON, 'New chat in chain', `Part ${next} · fresh or with a handover`)
    : ppBtn('start', CHAIN_ICON, 'Start the chain', 'Part 1 · with the brief'))
    + ppBtn('side', ONEOFF_ICON, 'New one-off chat', 'Brief only · not in the chain');

  const continuedBy = new Map(all.filter((s) => s.prevSession).map((s) => [s.prevSession, s]));
  const statusChip = (s) => {
    const st = tabStatus(convFor(s.id));
    return PROJECT_CHIP[st] ? `<span class="pj-chip ${st}">${PROJECT_CHIP[st]}</span>` : '';
  };
  const more = (s) => `<button class="pp-more" type="button" data-more="${escapeHtml(s.id)}" aria-label="Actions for ${escapeHtml(s.title)}">⋯</button>`;
  // One-off chats (v73, were "side chats"): their own section, not nested in the chain.
  // v95: newest first until you drag them; then your order, new ones on top.
  const oneOffs = applyOrder(uiOrders[`oneoff:${id}`],
    sides.slice().sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified)), (s) => s.id);
  const oneOffDrag = oneOffs.length > 1;
  const oneOffHtml = (s) => `<div class="pp-oneoff${omAttrs(s.id).cls}"${oneOffDrag ? ` data-drag-id="${escapeHtml(s.id)}"` : ''}${omAttrs(s.id).attr}>
      ${oneOffDrag ? `<span class="oc-grip" aria-hidden="true">${GRIP_ICON}</span>` : ''}
      <button class="pp-oneoff-open" type="button" data-open="${escapeHtml(s.id)}">
        <span class="pp-line"><b class="pp-oneoff-title">${OPEN_MARK}${escapeHtml(s.title)}</b>${statusChip(s)}</span>
        <small>${escapeHtml([s.part ? `started during Part ${s.part}` : null, relativeTime(s.lastModified)].filter(Boolean).join(' · '))}</small>
      </button>${more(s)}</div>`;
  const chain = parts.map((s, i) => {
    const c = convFor(s.id);
    const meta = relativeTime(s.lastModified);
    // Live text when the chat is open here; else the server's last line (v71).
    const snip = (c && lastSaid(c)) || s.lastLine || '';
    const handed = continuedBy.get(s.id);
    const drag = parts.length > 1
      ? `<button class="pp-grip" type="button" aria-label="Drag to reorder ${escapeHtml(s.title)}">${GRIP_ICON}</button>` : '';
    const om = omAttrs(s.id);
    return `<div class="pp-part${i === 0 ? ' latest' : ''}${om.cls}" data-drag-id="${escapeHtml(s.id)}"${om.attr}>
      ${drag}<span class="pp-num">${s.part ?? '·'}</span>
      <div class="pp-main">
        <div class="pp-line"><button class="pp-title" type="button" data-open="${escapeHtml(s.id)}">${OPEN_MARK}${escapeHtml(s.title)}</button>${
          i === 0 && parts.length > 1 ? '<span class="pp-recent">Most recent</span>' : ''}${statusChip(s)}${more(s)}</div>
        <div class="pp-meta">${escapeHtml(meta)}</div>
        ${snip ? `<div class="pp-snip">${escapeHtml(snip)}</div>` : ''}
        ${handed ? `<div class="pp-handed">↳ continued in ${escapeHtml(chainLabel(handed))}</div>` : ''}
      </div>
    </div>`;
  }).join('');

  // v77: a new part starts fresh by default, so the total is the brief alone.
  const est = [
    p.brief ? ['Project brief', p.briefTokens] : null,
  ].filter(Boolean);
  const total = est.reduce((n, [, v]) => n + v, 0);
  const optHandover = latest ? `<div class="pp-kv"><span>Handover, if chosen</span><b>+ ≈ ${estTokens(HANDOVER_EST)}</b></div>` : '';
  const details = `<div class="pp-label">A new part starts with</div>
      ${est.map(([k, v]) => `<div class="pp-kv"><span>${k}</span><b>≈ ${estTokens(v)}</b></div>`).join('')}
      <div class="pp-kv total"><span>Total (estimate)</span><b>≈ ${estTokens(total)}</b></div>
      ${optHandover}
      <div class="pp-label">Project</div>
      <div class="pp-kv"><span>Chats</span><b>${parts.length} part${parts.length === 1 ? '' : 's'} · ${sides.length} one-off</b></div>
      <div class="pp-kv"><span>Folder</span><b>${escapeHtml(p.path)}</b></div>
      <div class="pp-kv"><span>Brief</span><b>${p.brief ? 'CLAUDE.md' : 'none yet'}</b></div>
      ${p.codeFolders.length ? `<div class="pp-kv"><span>Code</span><b>${p.codeFolders.map(escapeHtml).join('<br>')}</b></div>` : ''}
      ${p.brief ? `<button class="pp-link" type="button" data-pp="brief">Open the folder in Files</button>` : ''}`;
  projectDetailsHtml = details;

  el.ppBody.innerHTML = `<div class="pp-doc">
      <h1 class="pp-name">${escapeHtml(p.name)}</h1>
      ${stateLabel(p.status?.state) ? `<button class="pp-status" type="button" data-pp="status">${stateChipHtml(p.status)}${
        p.status.note ? `<span class="pp-status-note">${escapeHtml(p.status.note)}</span>` : ''}</button>` : ''}
      ${p.area === 'archive' ? `<div class="pp-note">This project is in ${escapeHtml(projectsCfg?.archiveDir ?? 'the archive')}. Its chats are kept here.</div>` : ''}
      <div class="pp-actions">${actions}</div>
      <div class="pp-label">The chain${parts.length > 1 ? ' · newest first' : ''}</div>
      <div class="pp-chain">${chain || '<div class="pp-none">No chats yet. Start the chain to begin; the brief comes with it.</div>'}</div>
      <div class="pp-label">One-off chats</div>
      <div class="pp-explain">For questions and tangents. They get the brief but no handover, and never become the next part.</div>
      ${oneOffs.length ? `<div class="pp-oneoffs">${oneOffs.map(oneOffHtml).join('')}</div>` : '<div class="pp-none">None yet.</div>'}
    </div>
    <aside class="pp-aside">
      <div class="pp-label">Steps</div>
      <div class="pp-steps" id="ppSteps"></div>
      ${details}
    </aside>`;
  paintProjectSteps();
  if (onProjectPage() && todoSheetOpen()) renderProjectPane();
}

/*
 * v100: what the aside said beyond Steps — the new-part estimate and the
 * project's facts. On wide screens with the inspector showing, it lives in the
 * inspector's Project pane; otherwise in the page's aside, as before.
 */
let projectDetailsHtml = '';

function renderProjectPane() {
  const box = $('ipProject');
  if (box) box.innerHTML = projectDetailsHtml;
}

/**
 * v100: the aside's Steps — a summary of the three types, the next step, and
 * a button to the full pane (the sheet on a phone; the inspector column on
 * wide screens, shown again if it was hidden).
 */
function paintProjectSteps() {
  const box = $('ppSteps');
  if (!box || !onProjectPage()) return;
  const h = projectHost(proj.open);
  if (!h.sessionId) {
    if ($('ppInspBadge')) $('ppInspBadge').hidden = true;
    if (h === stepsHost()) renderTodoSheet();   // its last chat left the project
    box.innerHTML = '<div class="pp-none">No steps yet. Start the chain; Claude adds steps when you have something to run.</div>';
    return;
  }
  if (!h.todos) {
    // First paint, or the chat it reads through changed (a newer part): read it.
    box.innerHTML = '<div class="pp-none">Loading…</div>';
    reloadHost(h);
    return;
  }
  // v101: outdated by a write elsewhere — keep showing it while it re-reads.
  if (h.todosStale) reloadHost(h);
  const t = stepsTally(h);
  // The header button's badge: what needs you, as on the chat's.
  const badge = $('ppInspBadge');
  if (badge) {
    const n = t.decisions.n + t.notes.n + t.steps.n;
    badge.hidden = !n;
    badge.textContent = String(n);
  }
  const items = todoItemsOf(h);
  const next = items.find((x) => !x.done);
  const row = (k, label, value) => `<div class="pp-kv pp-sf"><span>${label}</span><b class="${t[k].fresh ? 'fresh' : ''}">${value}</b></div>`;
  box.innerHTML = [
    t.decisions.any ? row('decisions', 'Decisions', t.decisions.n ? `${t.decisions.n} waiting` : 'all decided') : '',
    t.notes.any ? row('notes', 'Heads-up', t.notes.n ? `${t.notes.n} new` : 'all seen') : '',
    row('steps', 'Steps', items.length ? `${items.length - t.steps.n} of ${items.length} done` : 'none yet'),
    next ? `<div class="pp-next"><small>Next · step ${items.indexOf(next) + 1}</small>${escapeHtml(next.text)}</div>` : '',
    '<button class="pp-link" type="button" data-pp="steps">Open Steps</button>',
  ].join('');
}

/** v100: show the project's Steps — the sheet on a phone, the inspector column on wide screens. */
function showProjectSteps() {
  if (isDesktop()) {
    document.body.classList.remove('insp-off');
    savePanels();
  }
  openTodoSheet('tasks');
}

/** Start a chat in a project: the next part, or a one-off (`side`) chat beside the latest. */
function newInProject(id, side) {
  const p = projectById(id);
  closeProjectPage();
  newSession();
  const c = active();
  c.projectId = id;
  c.side = side;
  c.joinProject = { project: id, side, prevSession: null };
  c.projectHeader = p?.header ?? null;
  paintFolder(c);
  paintAttachments();
  el.input.focus();
}

/** Record a fresh chat's project once it has an id (from rekey). */
async function joinProject(c) {
  const j = c.joinProject;
  c.joinProject = null;
  try {
    const { meta } = await api(`/api/sessions/${encodeURIComponent(c.sessionId)}/meta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(j),
    });
    applyProjectFields(c, meta ?? {});
    if (c.key === activeKey) paintFolder(c);
    refreshSessions();
  } catch (err) {
    // Not retried: the chat itself is fine, and ⋯ → Project… adds it by hand.
    showError(`Couldn't add this chat to ${projectName(j.project)}: ${err.message}. Use ⋯ → Project… to add it.`);
  }
}

el.ppBody.addEventListener('click', (e) => {
  if (e.target.closest('[data-ag="all"]')) { paintAgentPage(true); return; }
  const promptBtn = e.target.closest('.ag-prompt');
  if (promptBtn) {
    el.filesSheet.classList.add('open');
    el.scrim.classList.add('open');
    browse(promptBtn.dataset.path.split('/').slice(0, -1).join('/'));
    return;
  }
  const moreBtn = e.target.closest('[data-more]');
  if (moreBtn) { openPartMenu(moreBtn.dataset.more); return; }
  const open = e.target.closest('[data-open]');
  if (open) { openChatById(open.dataset.open); return; }
  const btn = e.target.closest('[data-pp]');
  if (!btn) return;
  const id = proj.open;
  const act = btn.dataset.pp;
  if (act === 'open') openChatById(btn.dataset.id);
  else if (act === 'steps') showProjectSteps();
  else if (act === 'start') newInProject(id, false);
  else if (act === 'side') newInProject(id, true);
  else if (act === 'status') openStatusDialog(id);
  else if (act === 'continue') {
    const latest = projectChats(id).parts[0];
    if (latest) openContinue({ from: latest.id, project: id });
  } else if (act === 'brief') {
    el.filesSheet.classList.add('open');
    el.scrim.classList.add('open');
    browse(projectById(id)?.path ?? '');
  }
});
$('ppBack').addEventListener('click', () => {
  state.view = el.projPage.dataset.mode === 'agent' ? 'agents' : 'projects';
  closeProjectPage();
  if (isDesktop()) { openHub(state.view); return; }   // v77: back to the hub it came from
  syncViewSeg();
  openDrawer();
});
$('ppMenu').addEventListener('click', () => { if ($('ppPop').hidden) openProjectMenu(proj.open); else setPpPop(false); });

/*
 * Drag a part to a new place in the chain (v73). The chain is drawn newest
 * first; the server wants Part 1 first. One-off chats follow their part
 * (renumberParts). Move up / down in ⋯ remains the non-drag way.
 */
dragList(el.ppBody, {
  item: '.pp-part[data-drag-id]',
  onSettle: () => paintProjectPage(),
  async onDrop(id, beforeId) {
    const project = proj.open;
    const parts = projectChats(project).parts;   // newest first, as drawn
    const was = parts.map((x) => x.id);
    const now = reorderIds(was, id, beforeId);
    if (now.join() === was.join()) return;
    await api(`/api/projects/${encodeURIComponent(project)}/order`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: now.slice().reverse() }),
    });
    await refreshSessions();
    if (now[0] !== was[0]) {
      const top = projectChats(project).parts[0];
      if (top) showError(`Part ${top.part} is now the most recent — new chats in the chain hand over from it.`, 'ok');
    }
  },
});
/* v95: drag a project's one-off chats into order, saved per project. */
dragList(el.ppBody, {
  item: '.pp-oneoff[data-drag-id]',
  onSettle: () => paintProjectPage(),
  onDrop(id, beforeId, ids) {
    const now = reorderIds(ids, id, beforeId);
    if (proj.open && now.join() !== ids.join()) return saveOrder(`oneoff:${proj.open}`, now);
  },
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // v93: a dialog or the ⋯ popover closes first; the page on the next press.
  if (!$('ppPop').hidden) { setPpPop(false); return; }
  if (document.querySelector('.sheet.open:not(.todo-sheet)')) { closeSheet(); return; }
  if (!el.projPage.hidden) closeProjectPage();
});

function syncViewSeg() {
  for (const b of el.viewSeg.querySelectorAll('button')) b.classList.toggle('on', b.dataset.view === state.view);
  el.chatSearch.placeholder = { agents: 'Search agent runs', projects: 'Search projects and chats', inbox: 'Search the inbox' }[state.view] ?? 'Search chats';
  el.archToggle.hidden = state.view !== 'chats';
  // v80: "Open tasks" filters projects and chats; on the Inbox and Agents it did nothing.
  el.todoFilter.hidden = state.view === 'inbox' || state.view === 'agents';
  $('hubTitle').textContent = HUB_TITLES[state.view] ?? 'Chats';
}

/* Drawer, Projects view: cards, "+ New", "See all" and suggestion buttons. */
el.sessionList.addEventListener('click', (e) => {
  const sg = e.target.closest('[data-sg]');
  if (sg) { answerSuggestion(sg.closest('.pj-suggest'), sg.dataset.sg); return; }
  const link = e.target.closest('[data-pj]');
  if (link?.dataset.pj === 'new') { openNewProjectDialog(); return; }
  if (link?.dataset.pj === 'all') { state.view = 'chats'; syncViewSeg(); refreshSessions(); return; }
  const card = e.target.closest('.pj-card, .pj-arch');
  if (card && !e.target.closest('.oc-grip')) openProjectPage(card.dataset.project);
});

/*
 * Drag to reorder in the shared list (v73 Open chats; v95 also the hub's open
 * tiles, Pinned, Projects and both Inbox sections). Open chats are the shared
 * tab order; the rest are saved orders (saveOrder). Each list drags only
 * within itself: siblingsOf() stays inside the row's own container.
 */
const LIST_ORDER_KEY = { 'pin-list': 'pinned', 'pj-grid': 'projects', 'ib-asks': 'inbox-asks', 'ib-unread': 'inbox-unread' };
dragList(el.sessionList, {
  item: '.open-card[data-drag-id], .cg-card[data-drag-id], .pin-list > [data-drag-id], .pj-card[data-drag-id], .ib-asks > [data-drag-id], .ib-unread > [data-drag-id]',
  onSettle: () => paintSessions(sessionCache),
  onDrop(id, beforeId, ids, row) {
    if (row.matches('.open-card, .cg-card')) {
      if (moveTab(id, beforeId)) renderTabs();
      return;
    }
    const box = Object.keys(LIST_ORDER_KEY).find((c) => row.parentElement.classList.contains(c));
    const now = reorderIds(ids, id, beforeId);
    if (box && now.join() !== ids.join()) return saveOrder(LIST_ORDER_KEY[box], now);
  },
});

/* ---- pickers on the shared pick sheet ---- */

function openPick(title, items) {
  el.pickTitle.textContent = title;
  el.pickList.innerHTML = items.join('');
  el.pickSheet.classList.add('open');
  el.scrim.classList.add('open');
}

function pickItem(action, id, label, desc, on = false) {
  return `<button class="pick-item${on ? ' on' : ''}" type="button" data-action="${action}" data-id="${escapeHtml(id)}">
    <span class="pick-main"><span class="pick-label">${escapeHtml(label)}</span>
    ${desc ? `<span class="pick-desc">${escapeHtml(desc)}</span>` : ''}</span></button>`;
}

/*
 * v93: one dialog for every project form, laid out like New chat in chain
 * (title, lede, small-caps labels, tiles, set-card fields, Cancel + action).
 * v92 used the plain pick sheet, which didn't match the rest of the app.
 * Folder lists are read from disk each time (/api/projects/folders): a
 * project is still a folder in the projects folder.
 */
const pd = { mode: null, from: null, start: 'new', sel: null, data: null, submit: null };

function openProjDialog({ title, lede = '', body = '', go, danger = false, cancel = 'Cancel', submit }) {
  closeSheet();
  $('pdTitle').textContent = title;
  $('pdLede').innerHTML = lede;   // callers escape
  $('pdLede').hidden = !lede;
  $('pdBody').innerHTML = body;
  $('pdErr').hidden = true;
  $('pdGo').textContent = go;
  $('pdGo').classList.toggle('danger', danger);
  $('pdGo').disabled = false;
  $('pdCancel').textContent = cancel;
  pd.submit = submit;
  $('projDialog').classList.add('open');
  el.scrim.classList.add('open');
}

function pdError(message) {
  $('pdErr').textContent = message;
  $('pdErr').hidden = !message;
}

/** A folder as a selectable row: the `@` menu's folder icon, name, then id and counts. */
function folderRowHtml(f, on) {
  const desc = [f.id, f.brief ? null : 'no brief', f.chats ? `${f.chats} chat${f.chats === 1 ? '' : 's'}` : 'no chats']
    .filter(Boolean).join(' · ');
  return `<button class="pd-row${on ? ' on' : ''}" type="button" role="radio" aria-checked="${on}" data-folder="${escapeHtml(f.id)}">
    <span class="ac-ico" aria-hidden="true">${ICONS.dir}</span>
    <span class="pd-row-text"><b>${escapeHtml(f.name)}</b><small>${escapeHtml(desc)}</small></span>
    <span class="pd-row-mark" aria-hidden="true">${on ? CHECK_ICON : ''}</span></button>`;
}

function folderListHtml(folders, empty) {
  return folders.length
    ? `<div class="set-card pd-list" role="radiogroup">${folders.map((f) => folderRowHtml(f, f.id === pd.sel)).join('')}</div>`
    : `<div class="set-card set-pad pd-none">${escapeHtml(empty)}</div>`;
}

async function loadFolders() {
  try {
    return await api('/api/projects/folders');
  } catch (err) {
    pdError(err.message);
    return null;
  }
}

/** "+ New": a new folder (default) or one already in the projects folder. */
async function openNewProjectDialog() {
  Object.assign(pd, { mode: 'new', from: null, start: 'new', sel: null, data: null });
  openProjDialog({
    title: 'New project',
    lede: `A project is a folder in ${escapeHtml(projectsCfg?.dir ?? 'projects')}/ with a CLAUDE.md brief. Its chats run as a chain.`,
    body: '<div class="pd-none">Loading folders…</div>',
    go: 'Create project',
    submit: submitNewProject,
  });
  const data = await loadFolders();
  if (!data || pd.mode !== 'new') return;
  pd.data = data;
  const n = data.folders.length;
  $('pdBody').innerHTML = `<div class="cont-label">How it starts</div>
    <div class="cont-tiles" role="radiogroup" aria-label="How it starts" data-pd="start">
      ${contTile({ k: 'new', role: 'radio', on: true, title: 'New folder', desc: `Creates it in ${escapeHtml(data.area)}/ with a starter brief.` })}
      ${contTile({ k: 'existing', role: 'radio', on: false, title: 'Existing folder', desc: `${n} folder${n === 1 ? '' : 's'} in ${escapeHtml(data.area)}/.` })}
    </div>
    <div data-part="new">
      <label class="cont-label" for="pdName">Name</label>
      <div class="set-card"><input class="pd-input" id="pdName" name="name" type="text" placeholder="e.g. Garden planner" autocomplete="off" maxlength="120"></div>
      ${data.domains.length ? `<div class="cont-label">Domain</div>
      <div class="pd-domains" role="radiogroup" aria-label="Domain">${data.domains.map(([d, label], i) =>
        `<button class="pd-domain${i === 0 ? ' on' : ''}" type="button" role="radio" aria-checked="${i === 0}" data-domain="${escapeHtml(d)}">
          <b>${escapeHtml(d)}</b><span>${escapeHtml(label)}</span></button>`).join('')}</div>` : ''}
      <div class="set-foot pd-preview"></div>
    </div>
    <div data-part="existing" hidden>
      <div class="cont-label">Folders in ${escapeHtml(data.area)}</div>
      ${folderListHtml(data.folders, 'No folders yet.')}
    </div>`;
  paintNewProject();
}

/** Show the chosen start, its action label, and the folder a typed name becomes. */
function paintNewProject() {
  const body = $('pdBody');
  for (const t of body.querySelectorAll('[data-pd="start"] .cont-tile')) {
    const on = t.dataset.k === pd.start;
    t.classList.toggle('on', on);
    t.setAttribute('aria-checked', String(on));
    t.querySelector('.cont-mark').innerHTML = on ? CHECK_ICON : '';
  }
  body.querySelector('[data-part="new"]').hidden = pd.start !== 'new';
  body.querySelector('[data-part="existing"]').hidden = pd.start !== 'existing';
  $('pdGo').textContent = pd.start === 'new' ? 'Create project' : 'Open project';
  // The server makes the real name (lib/projects.js folderNameFor); this is a preview.
  const name = $('pdName').value;
  const domain = body.querySelector('.pd-domain.on')?.dataset.domain;   // none when no domains are configured
  const slug = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
  body.querySelector('.pd-preview').innerHTML = slug
    ? `Creates <code>${escapeHtml(pd.data.area)}/${domain ? `${escapeHtml(domain)}--` : ''}${escapeHtml(slug)}/</code> with a starter CLAUDE.md.`
    : 'Type a name to see the folder it creates.';
}

async function submitNewProject() {
  if (pd.start === 'existing') {
    if (!pd.sel) return pdError('Pick a folder.');
    const id = pd.sel;
    closeSheet();
    openProjectPage(id);
    return;
  }
  const domain = $('pdBody').querySelector('.pd-domain.on')?.dataset.domain;
  const { id } = await projectOp('/api/projects', { name: $('pdName').value, domain });
  closeSheet();
  showError(`Created ${id}. Its CLAUDE.md is a starter brief; the first chat can write it.`, 'ok');
  await afterProjectChange(id);
}

/** Link (folders with no chats) or Merge (projects with chats). */
async function openFolderDialog(mode, from) {
  Object.assign(pd, { mode, from, sel: null, data: null });
  const name = escapeHtml(projectName(from));
  openProjDialog(mode === 'link' ? {
    title: 'Link to another folder',
    lede: `${name}'s chats move to the folder you pick and keep their part numbers. Folders that already have chats are under Merge.`,
    body: '<div class="pd-none">Loading folders…</div>',
    go: 'Link',
    submit: submitLink,
  } : {
    title: 'Merge into another project',
    lede: `${name}'s chain is added after the newest part of the project you pick, with its one-off chats and Steps.`,
    body: '<div class="pd-none">Loading folders…</div>',
    go: 'Merge',
    submit: submitMerge,
  });
  const data = await loadFolders();
  if (!data || pd.mode !== mode) return;
  pd.data = data;
  const shown = data.folders.filter((f) => f.id !== from && (mode === 'link' ? !f.chats : f.chats));
  $('pdBody').innerHTML = `<div class="cont-label">${mode === 'link' ? 'Folders with no chats' : 'Projects'}</div>
    ${folderListHtml(shown, mode === 'link' ? 'Every other folder has chats. Use Merge, or create a folder with + New.' : 'No other project has chats yet.')}
    <div class="set-foot pd-note"></div>`;
}

async function submitLink() {
  if (!pd.sel) return pdError('Pick a folder.');
  const { from, sel } = pd;
  await projectOp(`/api/projects/${encodeURIComponent(from)}/link`, { to: sel });
  closeSheet();
  showError(`${projectName(from)}'s chats now belong to ${sel}.`, 'ok');
  await afterProjectChange(sel);
}

async function submitMerge() {
  if (!pd.sel) return pdError('Pick a project.');
  const { from, sel } = pd;
  await projectOp(`/api/projects/${encodeURIComponent(from)}/merge`, { to: sel });
  closeSheet();
  await afterProjectChange(sel);
  // The merged project's folder no longer has chats: offer to archive it.
  if (projectById(from)?.area === 'active') {
    openProjDialog({
      title: `Merged into ${projectName(sel)}`,
      lede: `${escapeHtml(projectName(from))}'s folder has no chats now. Archive it?`,
      body: `<div class="set-foot">Moves <code>${escapeHtml(projectById(from).path)}/</code> to ${escapeHtml(projectsCfg?.archiveDir ?? 'the archive')}/. Nothing is deleted.</div>`,
      go: 'Archive',
      cancel: 'Keep',
      submit: () => setArea(from, 'archive'),
    });
  }
}

/** The merge picker says what it will do once a project is picked. */
function paintMergeNote() {
  const note = $('pdBody').querySelector('.pd-note');
  if (!note || pd.mode !== 'merge') return;
  if (!pd.sel) { note.textContent = ''; return; }
  const n = projectChats(pd.from).parts.length;
  const top = Math.max(0, ...projectChats(pd.sel).parts.map((x) => x.part ?? 0));
  note.textContent = n
    ? `${shortName(projectName(pd.from))} becomes ${n === 1 ? `Part ${top + 1}` : `Parts ${top + 1}–${top + n}`} of ${shortName(projectName(pd.sel))}.`
    : `${shortName(projectName(pd.from))} has no parts to add; its one-off chats and Steps move.`;
}

function openRenameDialog(id) {
  const p = projectById(id);
  if (!p) return;
  Object.assign(pd, { mode: 'rename', from: id });
  openProjDialog({
    title: 'Rename project',
    body: `<label class="cont-label" for="pdName">Name</label>
      <div class="set-card"><input class="pd-input" id="pdName" name="name" type="text" value="${escapeHtml(p.name)}" maxlength="120" autocomplete="off"></div>
      <div class="set-foot">${p.brief ? 'The heading at the top of CLAUDE.md.' : 'There is no CLAUDE.md yet: one is created with this heading.'}</div>
      <label class="cont-label" for="pdFolder">Folder</label>
      <div class="set-card"><input class="pd-input pd-mono" id="pdFolder" name="folder" type="text" value="${escapeHtml(id)}" maxlength="120" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
      <div class="set-foot">In ${escapeHtml(p.path.split('/')[0])}/. Chats, Steps and folder rules follow. Paths written inside notes are not changed.</div>`,
    go: 'Save',
    submit: async () => {
      const { id: now } = await projectOp(`/api/projects/${encodeURIComponent(id)}/rename`, {
        name: $('pdName').value, folder: $('pdFolder').value.trim(),
      });
      closeSheet();
      if (now !== id) showError(`Folder renamed to ${now}. Paths written inside notes still say ${id}.`, 'ok');
      await afterProjectChange(now);
    },
  });
}

/** v97: set the brief's Status line. The brief is the store; edits made elsewhere show on the next list. */
function openStatusDialog(id) {
  const p = projectById(id);
  if (!p) return;
  Object.assign(pd, { mode: 'status', from: id });
  const cur = p.status?.state ?? null;
  const chip = ([state, label]) => `<button class="pd-domain pd-state${state === cur ? ' on' : ''}" type="button" role="radio"
      aria-checked="${state === cur}" data-state="${state ?? ''}"><span>${state ? `<i class="pj-dot ${state}"></i>` : ''}${escapeHtml(label)}</span></button>`;
  openProjDialog({
    title: 'Project status',
    body: `<div class="cont-label">Status</div>
      <div class="pd-domains" role="radiogroup" aria-label="Status">${[...PROJECT_STATES, [null, 'No status']].map(chip).join('')}</div>
      <label class="cont-label" for="pdNote">Note</label>
      <div class="set-card"><input class="pd-input" id="pdNote" name="note" type="text" value="${escapeHtml(p.status?.note ?? '')}"
        maxlength="200" placeholder="e.g. waiting on a quote" autocomplete="off"></div>
      <div class="set-foot">${p.brief ? 'Saved to the Status line in CLAUDE.md.' : 'There is no CLAUDE.md yet: one is created with this status.'}
        No status removes the line.</div>`,
    go: 'Save',
    submit: async () => {
      const state = $('pdBody').querySelector('.pd-state.on')?.dataset.state || null;
      await projectOp(`/api/projects/${encodeURIComponent(id)}/status`, { state, note: $('pdNote').value });
      closeSheet();
      await afterProjectChange(proj.open);
    },
  });
}

function openRemoveDialog(id) {
  const n = projectChats(id).all.length;
  const p = projectById(id);
  Object.assign(pd, { mode: 'remove', from: id });
  openProjDialog({
    title: `Remove ${projectName(id)}?`,
    lede: `${n} chat${n === 1 ? '' : 's'} go back to loose chats and won't be suggested for this project again.`,
    body: `<div class="set-foot">${p
      ? `<code>${escapeHtml(p.path)}/</code> stays in the workspace. Delete it yourself if you want it gone.`
      : 'Nothing in the workspace changes.'}</div>`,
    go: 'Remove',
    danger: true,
    submit: async () => {
      const { unlinked } = await projectOp(`/api/projects/${encodeURIComponent(id)}/remove`);
      closeSheet();
      showError(`Removed ${projectName(id)}. ${unlinked} chat${unlinked === 1 ? '' : 's'} back to loose chats.`, 'ok');
      await afterProjectChange(null);
    },
  });
}

/** Archive or make active; an archived folder with no chats isn't listed, so its page closes. */
async function setArea(id, area) {
  await projectOp(`/api/projects/${encodeURIComponent(id)}/area`, { area });
  closeSheet();
  showError(`${projectName(id)} ${area === 'archive' ? `moved to ${projectsCfg?.archiveDir ?? 'the archive'}/` : 'is active again'}.`, 'ok');
  const keep = area === 'active' || projectChats(id).all.length;
  await afterProjectChange(proj.open === id && !keep ? null : proj.open);
}

/** One POST to the project routes; refusals come back as a sentence. */
function projectOp(path, body) {
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
}

/** After a change to a project: fresh lists, and the page re-opened under its (maybe new) id. */
async function afterProjectChange(openId) {
  proj.hosts.clear();
  await Promise.all([loadProjects(), refreshSessions()].map((x) => x.catch((err) => showError(err.message))));
  if (openId) openProjectPage(openId);
  else if (proj.open) closeProjectPage();
}

$('pdBody').addEventListener('click', (e) => {
  const tile = e.target.closest('[data-pd="start"] .cont-tile');
  if (tile) { pd.start = tile.dataset.k; pdError(''); paintNewProject(); if (pd.start === 'new') $('pdName').focus(); return; }
  const dom = e.target.closest('.pd-domain');
  if (dom) {
    for (const b of dom.parentElement.children) {
      b.classList.toggle('on', b === dom);
      b.setAttribute('aria-checked', String(b === dom));
    }
    if (pd.mode === 'new') paintNewProject();
    return;
  }
  const row = e.target.closest('.pd-row');
  if (row) {
    pd.sel = row.dataset.folder;
    pdError('');
    for (const r of row.parentElement.children) {
      const on = r === row;
      r.classList.toggle('on', on);
      r.setAttribute('aria-checked', String(on));
      r.querySelector('.pd-row-mark').innerHTML = on ? CHECK_ICON : '';
    }
    paintMergeNote();
  }
});
$('pdBody').addEventListener('input', () => { pdError(''); if (pd.mode === 'new') paintNewProject(); });
$('pdCancel').addEventListener('click', closeSheet);
$('pdForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pd.submit || $('pdGo').disabled) return;
  $('pdGo').disabled = true;
  pdError('');
  try {
    await pd.submit();
  } catch (err) {
    pdError(err.message);   // the dialog stays, so the form can be corrected
  } finally {
    $('pdGo').disabled = false;
  }
});

/** Chat row ⋯ → Project…: join, move, or leave. */
async function openProjectPicker(sessionId) {
  const data = proj.data ?? await loadProjects().catch(() => null);
  if (!data) return;
  proj.assigning = sessionId;
  const s = sessionCache.find((x) => x.id === sessionId);
  const used = new Set(sessionCache.filter((x) => x.project).map((x) => x.project));
  const list = data.projects.filter((p) => p.area === 'active')
    .sort((a, b) => Number(used.has(b.id)) - Number(used.has(a.id)) || a.name.localeCompare(b.name));
  openPick('Add to project', [
    ...(s?.project ? [pickItem('proj-assign', '', 'No project', `Leave ${projectName(s.project)}`)] : []),
    ...list.map((p) => pickItem('proj-assign', p.id, p.name,
      p.id === s?.project ? `In it now · ${chainLabel(s)}` : `${p.path} · joins as the next part`, p.id === s?.project)),
  ]);
}

/**
 * A part's or side chat's ⋯ on the project page (v72): place it in the chain,
 * switch between part and side chat, or take it out of the project.
 */
function openPartMenu(sessionId) {
  const { parts } = projectChats(proj.open);
  const s = sessionCache.find((x) => x.id === sessionId);
  if (!s) return;
  proj.assigning = sessionId;
  const i = parts.findIndex((x) => x.id === sessionId);   // parts are newest first, as drawn
  openPick(s.title, [
    pickItem('proj-open-chat', sessionId, 'Open', chainLabel(s)),
    ...(s.side ? [] : [
      ...(i > 0 ? [pickItem('proj-up', sessionId, 'Move up', `Becomes Part ${parts[i - 1].part}`)] : []),
      ...(i < parts.length - 1 ? [pickItem('proj-down', sessionId, 'Move down', `Becomes Part ${parts[i + 1].part}`)] : []),
    ]),
    s.side
      ? pickItem('proj-part', sessionId, 'Add it to the chain', 'Becomes the newest part; drag or Move up / down to place it')
      : pickItem('proj-side', sessionId, 'Take it out of the chain', `Becomes a one-off chat, filed under Part ${Math.max(1, (s.part ?? 1) - 1)}`),
    pickItem('proj-remove', sessionId, `Remove from ${shortName(projectName(proj.open))}`,
      'Back to loose chats, and not suggested for a project again. Nothing is deleted.'),
  ]);
}

/** Swap a part with its neighbour and send the whole chain order. */
async function movePart(sessionId, dir) {
  const project = proj.open;
  const parts = projectChats(project).parts.slice();   // newest first
  const i = parts.findIndex((x) => x.id === sessionId);
  const j = dir === 'up' ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= parts.length) return;
  [parts[i], parts[j]] = [parts[j], parts[i]];
  await api(`/api/projects/${encodeURIComponent(project)}/order`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order: parts.reverse().map((x) => x.id) }),
  });
}

/*
 * Project ⋯ (v93): a popover under the button, like the chat's ⋯ and the
 * context popover. A project whose folder is gone gets Link, Merge and Remove,
 * so its chats are never stranded.
 */
function openProjectMenu(id) {
  const p = projectById(id);
  const missing = !p && (proj.data?.missing ?? []).includes(id);
  if (!p && !missing) return;
  const n = projectChats(id).all.length;
  const chats = `${n} chat${n === 1 ? '' : 's'}`;
  const item = (act, label, sub, cls = '') => `<button class="ctx-pop-item${cls}" type="button" role="menuitem" data-pm="${act}">
    <b>${escapeHtml(label)}</b><small>${escapeHtml(sub)}</small></button>`;
  const archived = p?.area === 'archive';
  const items = missing ? [
    `<div class="ctx-pop-head">Folder not found</div>`,
    item('link', 'Link to another folder…', `Moves its ${chats} to a folder in ${projectsCfg?.dir ?? 'projects'}/`),
    item('merge', 'Merge into another project…', 'Adds its chain after that project\'s newest part'),
    item('remove', 'Remove project…', `${chats} go back to loose chats`, ' danger'),
  ] : [
    item('files', 'Open in Files', p.path),
    item('rename', 'Rename…', 'Name and folder'),
    item('status', 'Status…', stateLabel(p.status?.state) ?? 'Not set'),
    ...(archived ? [] : [
      item('link', 'Link to another folder…', n ? `Moves its ${chats} to a folder with none` : 'No chats to move yet'),
      item('merge', 'Merge into another project…', 'Adds this chain after that project\'s newest part'),
    ]),
    archived
      ? item('activate', 'Make active', `Moves the folder back to ${projectsCfg?.dir ?? 'projects'}/`)
      : item('archive', 'Archive', `Moves the folder to ${projectsCfg?.archiveDir ?? 'the archive'}/. Chats stay with it.`),
    item('remove', 'Remove project…', 'Chats go back to loose chats. The folder is kept.', ' danger'),
    ...(p.learned.length ? ['<div class="ctx-pop-head pp-pop-sub">Folder rules</div>',
      ...p.learned.map((f) => `<button class="ctx-pop-item" type="button" role="menuitem" data-pm="forget" data-folder="${escapeHtml(f)}">
        <b>Stop adding chats from ${escapeHtml(f)}</b><small>Chats already added stay</small></button>`)] : []),
  ];
  const pop = $('ppPop');
  pop.innerHTML = items.join('');
  pop.dataset.id = id;
  setPpPop(true);
}

function setPpPop(open) {
  const pop = $('ppPop');
  pop.hidden = !open;
  $('ppMenu').setAttribute('aria-expanded', String(open));
  if (!open) return;
  // Under the ⋯, right-aligned to it, inside the page.
  const b = $('ppMenu').getBoundingClientRect();
  const page = el.projPage.getBoundingClientRect();
  pop.style.top = `${b.bottom - page.top + 4}px`;
  pop.style.right = `${Math.max(8, page.right - b.right)}px`;
  pop.style.left = 'auto';
}

$('ppPop').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-pm]');
  if (!btn) return;
  const id = $('ppPop').dataset.id;
  const act = btn.dataset.pm;
  setPpPop(false);
  if (act === 'files') { handleProjectPick({ dataset: { action: 'proj-files', id } }); return; }
  if (act === 'forget') { handleProjectPick({ dataset: { action: 'proj-forget', id: btn.dataset.folder } }); return; }
  if (act === 'rename') { openRenameDialog(id); return; }
  if (act === 'status') { openStatusDialog(id); return; }
  if (act === 'link' || act === 'merge') { openFolderDialog(act, id); return; }
  if (act === 'remove') { openRemoveDialog(id); return; }
  try {
    await setArea(id, act === 'archive' ? 'archive' : 'active');
  } catch (err) {
    showError(err.message);
  }
});
document.addEventListener('click', (e) => {
  if (!$('ppPop').hidden && !e.target.closest('#ppPop, #ppMenu')) setPpPop(false);
}, true);

/** Handles this block's pick-sheet items; returns true when it did. */
async function handleProjectPick(item) {
  const { action, id } = item.dataset;
  if (action === 'proj-new') { closeSheet(); openProjectPage(id); return true; }
  if (action === 'proj-files') {
    closeSheet();
    el.filesSheet.classList.add('open');
    el.scrim.classList.add('open');
    browse(projectById(id)?.path ?? '');
    return true;
  }
  if (action === 'proj-forget') {
    closeSheet();
    try {
      await api('/api/projects/mappings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folder: id, project: null }),
      });
      await loadProjects();
      if (proj.open) paintProjectPage();
    } catch (err) { showError(err.message); }
    return true;
  }
  if (action === 'proj-assign') {
    const sid = proj.assigning;
    proj.assigning = null;
    closeSheet();
    // Leaving also stops suggestions, or "Always" would file it straight back.
    if (sid) await setMeta(sid, id ? { project: id } : { project: null, loose: true });
    return true;
  }
  if (action === 'proj-open-chat') { closeSheet(); openChatById(id); return true; }
  if (['proj-up', 'proj-down', 'proj-side', 'proj-part', 'proj-remove'].includes(action)) {
    closeSheet();
    try {
      if (action === 'proj-up' || action === 'proj-down') await movePart(id, action.slice(5));
      else {
        const patch = { 'proj-side': { side: true }, 'proj-part': { side: false }, 'proj-remove': { project: null, loose: true } }[action];
        await api(`/api/sessions/${encodeURIComponent(id)}/meta`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
        });
        // Close the gap it leaves: Part 1..n again. "Continued in Part N" is
        // worked out from prevSession when drawn, so it stays true.
        await refreshSessions();
        const order = projectChats(proj.open).parts.slice().reverse().map((x) => x.id);
        if (order.length) {
          await api(`/api/projects/${encodeURIComponent(proj.open)}/order`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }),
          });
        }
      }
    } catch (err) {
      showError(err.message);
    }
    await refreshSessions();
    if (proj.open) paintProjectPage();
    return true;
  }
  return false;
}

/* ---- Continue sheet ---- */

/*
 * "New chat in chain" (v70; v73 rewrite; v77 tiles). Two choices, as tiles:
 * how the chat starts (fresh, the default, or with a handover) and, in a
 * project, whether the brief line goes with the first message. Steps aren't
 * offered: since v76 they are shared, so the new chat already sees them.
 * Facts the wording rests on:
 *  - Handover: HANDOVER_PROMPT run on the OLD session in plan mode
 *    (server.js /continue and /api/chat/handover), so it adds one turn to that
 *    chat's transcript. Text lands unsent in the new chat's composer.
 *  - Brief: projectHeader, one line pointing at CLAUDE.md; Claude reads it.
 */
async function openContinue({ from, project }) {
  if (!from) return;
  if (project && !projectById(project)) await loadProjects().catch(() => {});
  const p = project ? projectById(project) : null;
  const src = convFor(from);
  const sess = sessionCache.find((s) => s.id === from);
  const next = p ? Math.max(0, ...projectChats(p.id).parts.map((s) => s.part ?? 0)) + 1 : null;
  let lid = null;
  try {
    lid = (await api(`/api/sessions/${encodeURIComponent(from)}/todos`)).list?.id ?? null;
  } catch { /* no steps file: nothing to share */ }
  const srcInfo = sess ?? src;
  const srcLabel = p && (srcInfo?.part || srcInfo?.side) ? chainLabel(srcInfo) : 'This chat';
  const used = src?.context?.used ?? null;
  const pct = src?.context?.window ? Math.round((src.context.used / src.context.window) * 100) : null;
  proj.cont = { from, project: p?.id ?? null, title: src?.title ?? sess?.title ?? 'chat', next, lid,
    srcLabel, newLabel: p ? `Part ${next}` : 'The new chat', used, pct,
    want: { handover: false, brief: Boolean(p?.brief) }, running: false };
  $('contTitle').textContent = p ? `New chat in chain · Part ${next}` : 'New chat from this one';
  paintContinue();
  el.contSheet.classList.add('open');
  el.scrim.classList.add('open');
}

const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function contTile({ k, role, on, title, desc, est = null, disabled = false, busy = false }) {
  return `<button class="cont-tile${on ? ' on' : ''}${busy ? ' busy' : ''}" type="button" role="${role}" data-k="${k}"
      aria-checked="${on}"${disabled ? ' disabled' : ''}>
    <span class="cont-mark" aria-hidden="true">${busy ? '<i class="cont-spin"></i>' : on ? CHECK_ICON : ''}</span>
    <span class="cont-tile-text"><b>${escapeHtml(title)}</b><small>${desc}</small></span>
    ${est ? `<span class="cont-est">≈ ${estTokens(est)}</span>` : ''}
  </button>`;
}

function paintContinue() {
  const job = proj.cont;
  if (!job) return;
  const p = job.project ? projectById(job.project) : null;
  const { want, running } = job;
  const est = (want.handover ? HANDOVER_EST : 0) + (want.brief ? (p?.briefTokens ?? 0) : 0);
  $('contLede').innerHTML = (job.used
    ? `${escapeHtml(job.srcLabel)} is ${job.pct}% full (<b class="warn">${tokens(job.used)}</b>). `
    : '') + `${escapeHtml(job.newLabel)} starts at <b class="ok">≈ ${estTokens(est)}</b>.`;
  const from = escapeHtml(job.srcLabel);
  $('contStart').innerHTML = [
    contTile({ k: 'fresh', role: 'radio', on: !want.handover, disabled: running,
      title: 'Fresh',
      desc: p ? 'Claude picks up context from the project folder and its brief. Best for most chains.'
        : 'An empty chat. Claude picks up context from the workspace as it works.' }),
    contTile({ k: 'handover', role: 'radio', on: want.handover, disabled: running, busy: running && want.handover,
      title: running && want.handover ? 'Writing handover…' : 'With a handover',
      desc: `${from} writes a summary in one read-only turn — goal, state, decisions, next step. You read it before it's sent.`,
      est: HANDOVER_EST }),
  ].join('');
  $('contIncLabel').hidden = !p;
  $('contInclude').hidden = !p;
  $('contInclude').innerHTML = p ? contTile({ k: 'brief', role: 'switch', on: want.brief, disabled: running || !p.brief,
    title: 'Project brief',
    desc: p.brief ? `One line pointing to <code>${escapeHtml(p.brief)}</code>; Claude reads the file itself.`
      : `${escapeHtml(p.path)}/ has no CLAUDE.md.`,
    est: p.brief ? p.briefTokens : null }) : '';
  $('contGo').textContent = running ? (want.handover ? 'Writing handover…' : 'Opening…')
    : want.handover ? 'Write handover' : `Open ${job.newLabel === 'The new chat' ? 'new chat' : job.newLabel}`;
  $('contGo').disabled = running;
  $('contCancel').disabled = running;
}

for (const id of ['contStart', 'contInclude']) {
  $(id).addEventListener('click', (e) => {
    const tile = e.target.closest('.cont-tile');
    const job = proj.cont;
    if (!tile || tile.disabled || !job || job.running) return;
    const k = tile.dataset.k;
    if (k === 'fresh') job.want.handover = false;
    else if (k === 'handover') job.want.handover = true;
    else if (k === 'brief') job.want.brief = !job.want.brief;
    paintContinue();
  });
}
$('contCancel').addEventListener('click', closeSheet);
$('contGo').addEventListener('click', runContinue);

async function runContinue() {
  const job = proj.cont;
  if (!job || job.running) return;
  const want = { ...job.want };
  job.running = true;
  paintContinue();
  try {
    let text = null;
    if (want.handover) {
      const run = job.project
        ? await api(`/api/projects/${encodeURIComponent(job.project)}/continue`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromSession: job.from }),
        })
        : await api('/api/chat/handover', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: job.from }),
        });
      text = await collectRun(run.runId);
      if (!text) throw new Error('The handover came back empty.');
    }
    proj.cont = null;
    closeSheet();
    closeProjectPage();
    newSession();
    const c = active();
    if (job.project) {
      c.projectId = job.project;
      c.joinProject = { project: job.project, side: false, prevSession: job.from };
      if (want.brief) c.projectHeader = projectById(job.project)?.header ?? null;
    }
    // Outside a project, the new chat inherits this chat's Steps (rekey sends it).
    if (!job.project && job.lid) c.inheritSteps = job.lid;
    if (text) {
      const seeded = `Picking up from an earlier conversation. Here is the handover.\n\n${text}`;
      c.draft = seeded;
      el.input.value = seeded;
      autoGrow();
    }
    paintFolder(c);
    paintAttachments();
    updateSendEnabled();
    showError(text ? 'Handover ready — read it over, then send.' : 'New chat ready.', 'ok');
  } catch (err) {
    showError(err.message);
    job.running = false;
    paintContinue();
  }
}

/**
 * A stable per-install ID, used to key push subscriptions when the access
 * provider can't identify the device itself. Lost on a PWA reinstall, which is
 * why the server prefers a provider-supplied device key when there is one.
 */
function deviceId() {
  const KEY = 'aaa.deviceId';
  let id = null;
  try { id = localStorage.getItem(KEY); } catch { /* private mode */ }
  if (!id) {
    id = crypto.randomUUID();
    try { localStorage.setItem(KEY, id); } catch { /* ignore */ }
  }
  return id;
}

/* ---------------- registered devices ---------------- */

/*
 * Reinstalling the PWA issues a new push token, and Apple keeps accepting pushes
 * to the old one. The server now replaces a device's old entry when that device
 * re-registers (keyed by device); "This device only" remains for anything
 * that slips past, e.g. a reinstall the server could not recognise.
 *
 * There is no probe-every-device button: iOS displays every push it delivers,
 * so probing for dead tokens would buzz the live ones.
 */
async function refreshDevices() {
  try {
    const { devices } = await api('/api/push/devices');
    const sub = await currentSubscription();
    const others = devices.filter((d) => d.endpoint !== sub?.endpoint).length;
    const label = (d) => {
      const name = d.name ?? `unnamed …${d.id.slice(-4)}`;
      if (d.endpoint === sub?.endpoint) return `${name} (this one)`;
      const when = d.seenAt ?? d.addedAt;
      return when ? `${name}, ${new Date(when).toLocaleDateString([], { day: 'numeric', month: 'short' })}` : name;
    };
    $('deviceCount').textContent = `${devices.length} device${devices.length === 1 ? '' : 's'}`
      + (devices.length ? `: ${devices.map(label).join(' · ')}` : '');
    $('keepThisBtn').disabled = !sub || others === 0;
  } catch { /* leave the row as it is */ }
}

$('keepThisBtn').addEventListener('click', async () => {
  const btn = $('keepThisBtn');
  btn.disabled = true;
  try {
    const sub = await currentSubscription();
    if (!sub) throw new Error('Notifications are off on this device.');
    const { removed } = await api('/api/push/keep-only', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    });
    showError(removed ? `Removed ${removed} other device${removed === 1 ? '' : 's'}.` : 'Nothing to remove.', 'ok');
  } catch (err) {
    showError(err.message);
  }
  await refreshDevices();
});

loadModelChoices();


/*
 * iOS suspends a backgrounded PWA and tears down its EventSource. Coming back
 * is exactly when a chat would be found frozen, so re-read anything that was
 * mid-turn rather than waiting for the user to spot it.
 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // iOS tears down every EventSource when the app is backgrounded. Background
  // runs can last minutes, so resume each from where it stopped.
  for (const conv of convs.values()) {
    if (conv.bg?.es && conv.bg.es.readyState === EventSource.CLOSED) {
      attachBg(conv, conv.bg.runId, conv.bg.lastSeq);
    }
  }
  const c = active();
  if (!c?.sessionId) return;
  if (c.streaming && c.es && c.es.readyState === EventSource.OPEN) return;
  if (c.streaming || c.reconnecting) {
    c.es?.close();
    c.es = null;
    c.streaming = false;
    c.reconnecting = false;
    clearTimeout(c.reconnectTimer);
    setStreamingUI();
    resyncConversation(c, { quiet: true });
  }
});


/* ---------------- status signal settings ---------------- */

function syncStatusControls() {
  $('stEnabled').checked = statusPrefs.enabled;
  $('stTint').checked = statusPrefs.tint;
  $('stBlur').checked = statusPrefs.blur;
  $('stAlert').checked = statusPrefs.alert;
  $('stAutoScroll').checked = statusPrefs.autoScroll;
  // Sub-options are meaningless with the master off; disable rather than hide
  // so it stays clear what turning it on would give you.
  $('statusSubs').classList.toggle('off', !statusPrefs.enabled);
  for (const id of ['stTint', 'stBlur', 'stAlert']) $(id).disabled = !statusPrefs.enabled;
}

for (const [id, key] of [['stEnabled', 'enabled'], ['stTint', 'tint'], ['stBlur', 'blur'], ['stAlert', 'alert'], ['stAutoScroll', 'autoScroll']]) {
  $(id).addEventListener('change', (e) => {
    statusPrefs[key] = e.target.checked;
    saveStatusPrefs();
    syncStatusControls();
    applyStatus();
  });
}

/*
 * Drag to reorder. On touch a press must be held before it becomes a drag, so
 * a quick swipe still scrolls the strip — the iOS home-screen convention. A
 * mouse drags as soon as it moves. The click that ends a drag is swallowed so
 * it does not also switch chat.
 */
const TAB_HOLD_MS = 350;
const TAB_SLOP_PX = 8;

el.tabStrip.addEventListener('pointerdown', (e) => {
  const tab = e.target.closest('.tab');
  if (!tab || e.button > 0 || e.target.closest('.tab-close')) return;
  tabDrag = { key: tab.dataset.key, tab, x0: e.clientX, x: e.clientX, id: e.pointerId,
    touch: e.pointerType !== 'mouse', active: false, timer: null };
  if (tabDrag.touch) tabDrag.timer = setTimeout(() => startTabDrag(), TAB_HOLD_MS);
});

function startTabDrag() {
  if (!tabDrag || tabDrag.active) return;
  tabDrag.active = true;
  tabDrag.tab.classList.add('dragging');
  el.tabStrip.classList.add('reordering');
  try { tabDrag.tab.setPointerCapture(tabDrag.id); } catch { /* pointer already gone */ }
  navigator.vibrate?.(10);
}

el.tabStrip.addEventListener('pointermove', (e) => {
  if (!tabDrag || e.pointerId !== tabDrag.id) return;
  tabDrag.x = e.clientX;
  const moved = Math.abs(e.clientX - tabDrag.x0);
  if (!tabDrag.active) {
    // A touch that moves before the hold completes is a scroll, not a drag.
    if (tabDrag.touch) { if (moved > TAB_SLOP_PX) cancelTabDrag(); return; }
    if (moved > TAB_SLOP_PX / 2) startTabDrag(); else return;
  }
  tabDrag.tab.style.transform = `translateX(${e.clientX - tabDrag.x0}px)`;
  // Near an edge, scroll so tabs off-screen can be reached.
  const r = el.tabStrip.getBoundingClientRect();
  if (e.clientX < r.left + 30) el.tabStrip.scrollLeft -= 8;
  else if (e.clientX > r.right - 30) el.tabStrip.scrollLeft += 8;
});

// Once a drag has begun, the strip must not scroll under it. Safari only
// honours this from a non-passive touchmove listener.
el.tabStrip.addEventListener('touchmove', (e) => {
  if (tabDrag?.active) e.preventDefault();
}, { passive: false });

// A held press would otherwise raise the iOS callout / context menu.
el.tabStrip.addEventListener('contextmenu', (e) => {
  if (tabDrag) e.preventDefault();
});

function finishTabDrag() {
  if (!tabDrag) return;
  const { key, active: wasDragging, x } = tabDrag;
  cancelTabDrag();
  if (!wasDragging) return;
  // Drop before the first other tab whose midpoint is right of the pointer.
  const others = [...el.tabStrip.querySelectorAll('.tab')].filter((n) => n.dataset.key !== key);
  const target = others.find((n) => {
    const r = n.getBoundingClientRect();
    return x < r.left + r.width / 2;
  });
  moveTab(key, target?.dataset.key ?? null);
  tabDragJustEnded = true;
  setTimeout(() => { tabDragJustEnded = false; }, 0);
  renderTabs();
}

function cancelTabDrag() {
  if (!tabDrag) return;
  clearTimeout(tabDrag.timer);
  tabDrag.tab.classList.remove('dragging');
  tabDrag.tab.style.transform = '';
  el.tabStrip.classList.remove('reordering');
  tabDrag = null;
  if (tabsDirty) { tabsDirty = false; renderTabs(); }
}

let tabDragJustEnded = false;
el.tabStrip.addEventListener('pointerup', finishTabDrag);
el.tabStrip.addEventListener('pointercancel', cancelTabDrag);

el.tabStrip.addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (!tab) return;
  if (tabDragJustEnded) return;   // the drop, not a tap
  if (e.target.closest('.tab-close')) closeTab(tab.dataset.key);
  else openTab(tab.dataset.key);
});

$('statusAlertBtn').addEventListener('click', hideStatusAlert);
// The overlay's own click handler dismisses it once this bubbles up.
$('statusAlertJump').addEventListener('click', jumpFromAlert);
// Tapping anywhere on the overlay dismisses it — a full-screen card that can
// only be closed by a small button is a trap on a phone.
$('statusAlert').addEventListener('click', hideStatusAlert);

syncStatusControls();
applyStatus();
