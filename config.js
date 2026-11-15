import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

// Our own state lives beside the app, never inside Claude Code's session
// store — renaming a chat must not touch its transcript.
export const DATA_DIR = path.join(APP_DIR, 'data');
export const SESSION_NAMES_FILE = path.join(DATA_DIR, 'session-names.json');

/*
 * Settings come from the environment, optionally via a `.env` file beside this
 * one (loaded with Node's built-in parser — no dependency). Every setting is
 * documented in docs/configuration.md, with a starting point in .env.example.
 */
const ENV_FILE = path.join(APP_DIR, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const env = (name, fallback = '') => {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
};
const list = (name) => env(name).split(',').map((s) => s.trim()).filter(Boolean);

/** Collected rather than thrown one at a time, so a first run reports every gap at once. */
export const CONFIG_ERRORS = [];

// Bind loopback by default. Header-based providers (tailscale, cloudflare-access)
// are only trustworthy when their proxy is the sole route in — lib/auth enforces
// that at start-up. Anything else needs the password provider and TLS.
export const HOST = env('AAA_HOST', '127.0.0.1');
// PORT (unprefixed) is still honoured so a test instance can run alongside.
export const PORT = Number(env('AAA_PORT', env('PORT', '3120')));

/** The directory Claude Code runs in: its files, CLAUDE.md, skills and sessions. */
export const WORKSPACE_DIR = path.resolve(env('AAA_WORKSPACE_DIR', '.'));
if (!env('AAA_WORKSPACE_DIR')) {
  CONFIG_ERRORS.push('AAA_WORKSPACE_DIR is not set — point it at the directory Claude Code should work in.');
} else if (!fs.existsSync(WORKSPACE_DIR) || !fs.statSync(WORKSPACE_DIR).isDirectory()) {
  CONFIG_ERRORS.push(`AAA_WORKSPACE_DIR does not exist or is not a directory: ${WORKSPACE_DIR}`);
}

/**
 * The installed `claude` binary. The SDK is installed without its bundled CLI,
 * so the app and the terminal always run the same version. Defaults to the
 * first `claude` on PATH (then ~/.local/bin, where the installer puts it —
 * systemd's PATH usually omits it), resolved to an absolute path because the
 * SDK needs one.
 */
function whichClaude() {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin')];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, 'claude');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return '';
}
export const CLAUDE_BIN = env('AAA_CLAUDE_BIN', whichClaude());
if (!CLAUDE_BIN) {
  CONFIG_ERRORS.push('Claude Code was not found on PATH. Install it and sign in, or set AAA_CLAUDE_BIN.');
}

/**
 * Which access provider authenticates requests: `tailscale`,
 * `cloudflare-access` or `password`. See lib/auth/ and docs/install.md.
 */
export const AUTH_PROVIDER = env('AAA_AUTH_PROVIDER', '');

/**
 * The one identity allowed in under the header providers. Deliberately a
 * single value, not a list: the app runs on one person's Claude sign-in, and
 * Anthropic's terms do not allow making an account available to anyone else.
 */
export const ALLOWED_USER = env('AAA_ALLOWED_USER', '').toLowerCase();

/** Cloudflare Access: team domain (`<team>.cloudflareaccess.com`) and the application's AUD tag. */
export const CF_TEAM_DOMAIN = env('AAA_CF_TEAM_DOMAIN', '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
export const CF_AUD = env('AAA_CF_AUD', '');

/** TLS for serving HTTPS directly (password provider on a LAN or open port). */
export const TLS_CERT = env('AAA_TLS_CERT', '');
export const TLS_KEY = env('AAA_TLS_KEY', '');
/** Set to 1 when a reverse proxy in front of the app terminates TLS for it. */
export const BEHIND_TLS_PROXY = env('AAA_BEHIND_TLS_PROXY', '') === '1';

/** Password provider: how long a sign-in lasts without use. */
export const SESSION_TTL_DAYS = Number(env('AAA_SESSION_TTL_DAYS', '30'));

/**
 * Contact for Web Push (the VAPID `sub` claim). Push services, Apple's
 * included, reject a missing or placeholder contact. Falls back to the allowed
 * identity when that is an email address.
 */
export const PUSH_CONTACT = env('AAA_PUSH_CONTACT', ALLOWED_USER.includes('@') ? ALLOWED_USER : '');

/*
 * Matches Claude Code's own default (`auto`) rather than overriding it.
 *
 * `auto` runs a classifier: routine work proceeds, anything it won't vouch for
 * is escalated. This app previously forced `acceptEdits`, which made the phone
 * behave differently from the terminal for no good reason. It also pairs with
 * interactive prompts — under `acceptEdits` almost nothing reached them.
 */
export const DEFAULT_PERMISSION_MODE = env('AAA_DEFAULT_PERMISSION_MODE', 'auto');

/**
 * Directories granted to every spawned run via `--add-dir`.
 *
 * Without this the run's only allowed directory is the workspace, so a write
 * outside it needs approval. Listing a directory here (for example this app's
 * own source, if you want to edit it from the phone) removes that prompt.
 * Comma-separated absolute paths.
 */
export const EXTRA_DIRS = list('AAA_EXTRA_DIRS');

export const EFFORT_LEVELS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Scheduled agents that share the workspace as their working directory, so
 * their runs land in the same transcript store as real conversations.
 *
 * Runs are *detected* generically — an agent run's first user message starts
 * `# <Name> — Core Prompt` — so an unlisted agent still gets classified and
 * grouped. The optional registry file only adds what a transcript can't
 * supply: which systemd units schedule it and where its prompts live.
 *
 * AAA_AGENTS_FILE points at a JSON array of:
 *   { "name": "Reporter",
 *     "aliases": ["Report Agent"],        // other headings its prompt uses
 *     "detect": ["You are Reporter"],     // prompt prefixes for agents that
 *                                         // don't use the heading convention
 *     "units": ["reporter-daily"],        // systemd --user units
 *     "listener": "reporter-listener",    // optional long-running unit
 *     "prompts": ["prompts/reporter.md"] } // workspace-relative
 */
function loadAgents() {
  const file = env('AAA_AGENTS_FILE');
  if (!file) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
    return parsed.filter((a) => a && typeof a.name === 'string');
  } catch (err) {
    CONFIG_ERRORS.push(`AAA_AGENTS_FILE could not be read: ${err.message}`);
    return [];
  }
}
export const AGENTS = loadAgents();

export const SYSTEMD_USER_DIR = path.join(os.homedir(), '.config', 'systemd', 'user');

/*
 * Built-in tools allowlisted alongside the MCP servers.
 *
 * Scheduling and background tasks are only reachable if the model may call
 * these; a non-interactive run cannot answer a permission prompt, so anything
 * not listed here is refused outright. Cron jobs run Claude autonomously on a
 * schedule — that is the point of the feature, but it is worth knowing.
 */
export const ALLOWED_BUILTIN_TOOLS = [
  'CronList', 'CronCreate', 'CronDelete',
  'TaskList', 'TaskOutput', 'TaskGet',
];

/**
 * MCP tool patterns passed to --allowedTools on every run.
 *
 * Non-interactive `claude -p` cannot answer a permission prompt, so MCP calls
 * are refused unless named here. Verified 2026-08-23 that both `acceptEdits`
 * and `auto` refuse them otherwise, and that a blanket `mcp__*` does not work.
 *
 * A whole-server entry (`mcp__github__*`) also covers that server's write and
 * delete operations — sending mail, deleting files — with no confirmation
 * step. Name individual tools instead of using `*` to narrow what a phone
 * session can reach, or set AAA_PROMPT_FOR_MCP=1 to be asked each time.
 * Comma-separated; empty by default.
 */
export const ALLOWED_MCP_SERVERS = list('AAA_ALLOWED_MCP_SERVERS');

export const PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan',
];

// Keep a finished run's event buffer around this long so a phone that
// reconnects after being locked can still replay what it missed.
/*
 * A per-turn dollar ceiling and an overload fallback. The SDK enforces the
 * budget itself; without one a runaway agentic turn is only discoverable after
 * the fact, which is a poor property for something driven from a phone.
 * Set AAA_MAX_BUDGET_USD to 0 to disable.
 */
/*
 * Disabled by default (0 = no cap).
 *
 * On a Claude subscription `total_cost_usd` is a notional list-price figure,
 * not a bill — capping on it would interrupt real work over a number
 * nobody is charged. Set AAA_MAX_BUDGET_USD to a dollar figure to re-enable a
 * per-turn ceiling; the SDK enforces it and ends the turn when it is reached.
 */
export const MAX_BUDGET_USD = Number(process.env.AAA_MAX_BUDGET_USD || 0);
/*
 * Off by default.
 *
 * `--fallback-model` switches model when the primary is overloaded or
 * unavailable. That silently overrides the model chosen in the run bar, and the
 * substitution only becomes visible after the turn — which undermines the point
 * of picking a model per chat. An overload is better surfaced than hidden.
 *
 * It also made Sonnet unselectable: the SDK rejects a fallback that names the
 * same model as the main one, so choosing Sonnet crashed the run at startup.
 * `sameModelFamily()` in runs.js now guards that, but the default stays off.
 *
 * Set AAA_FALLBACK_MODEL=sonnet (or any model) to re-enable.
 */
export const FALLBACK_MODEL = env('AAA_FALLBACK_MODEL');

/*
 * How long a permission prompt waits before denying.
 *
 * Generous on purpose: the phone may be locked or the app backgrounded when the
 * prompt fires. The request is a buffered event, so it replays on reconnect —
 * a short timeout would deny things the user never had a chance to see.
 */
export const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

/*
 * How long a conversation's `claude` process is kept alive after its last turn.
 *
 * Persistence exists to make follow-ups fast; past ~20 minutes nobody is
 * following up, and the process is just holding memory and MCP connections.
 * Without this the app leaked one process per conversation forever — measured
 * seven live children after a day of use.
 *
 * Reaping loses nothing but warm-cache speed: the transcript is on disk and the
 * next message resumes it.
 */
export const SESSION_IDLE_MS = Number(process.env.AAA_SESSION_IDLE_MS || 20 * 60 * 1000);

/** Hard ceiling on concurrent conversations; the oldest idle one is reaped. */
export const MAX_LIVE_SESSIONS = Number(process.env.AAA_MAX_LIVE_SESSIONS || 4);

/*
 * Whether MCP calls prompt instead of being pre-approved.
 *
 * Default false, preserving existing behaviour: the six connectors in
 * ALLOWED_MCP_SERVERS run without asking. Set AAA_PROMPT_FOR_MCP=1 to be asked for
 * each one — safer, since whole-server approval covers send-mail and delete,
 * but it means prompts during routine work.
 */
export const PROMPT_FOR_MCP = env('AAA_PROMPT_FOR_MCP') === '1';

/*
 * How long a finished run's event buffer is kept for replay.
 *
 * Raised from 15 minutes: a phone asleep when the turn completed reconnected
 * after the run had been discarded, got a 404, and EventSource treats that as
 * fatal. The client now falls back to reading the transcript, but a longer
 * window means the common case never reaches that path and the reply simply
 * streams in on wake.
 */
export const RUN_TTL_MS = 60 * 60 * 1000;
export const MAX_BUFFERED_EVENTS = 20000;
export const MAX_RUNS = 50;

export const SSE_HEARTBEAT_MS = 15000;

// Claude Code encodes a project's session directory by replacing every
// non-alphanumeric character in its absolute path with a hyphen.
// '/home/you/my work' -> '-home-you-my-work'
export function sessionDirFor(dir) {
  return path.join(os.homedir(), '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
}

export const SESSION_DIR = sessionDirFor(WORKSPACE_DIR);

// Uploads, handovers and exports land here, relative to the workspace.
export const UPLOAD_SUBDIR = env('AAA_UPLOAD_DIR', 'uploads');

/**
 * Prefix for files the app writes on Claude's behalf (handovers, exported
 * chats) — e.g. `gen--` to mark them as generated. Empty by default.
 */
export const GENERATED_PREFIX = env('AAA_GENERATED_PREFIX', '');

/**
 * Where each chat's task list lives by default, one Markdown file per session.
 * Outside the workspace on purpose: most chats' to-dos are ephemeral. A chat can
 * opt into a workspace folder from its task sheet ("Save tasks to…").
 * Format: CLAUDE.md § Chat task lists.
 */
export const TODOS_DIR = path.resolve(env('AAA_TODOS_DIR', path.join(DATA_DIR, 'chat-tasks')));
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// Folder downloads. The phone holds the whole zip in memory before the share
// sheet opens, so this is a memory limit for the handset, not the server. It
// also keeps every archive under the 4 GiB a plain (non-ZIP64) zip can hold.
export const MAX_ZIP_BYTES = 500 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 20000;

// Never list or serve these when browsing the workspace.
export const HIDDEN_ENTRIES = new Set(['.git', '.obsidian', '.trash', '.DS_Store']);

/**
 * Projects. A project is a folder in the projects folder; its `CLAUDE.md` is
 * the brief. Folders moved to the archive folder keep their chats.
 *
 * Off by default: Settings → Projects turns it on and creates both folders
 * (lib/settings.js, data/settings.json). Setting AAA_PROJECTS_DIR here turns
 * it on from the server's configuration instead, and locks the switch.
 * Both are paths relative to the workspace, one level deep.
 */
export const PROJECTS_DIR_ENV = env('AAA_PROJECTS_DIR');
export const ARCHIVE_DIR_ENV = env('AAA_ARCHIVE_DIR');

/*
 * Optional numbered prefixes for new project folders, e.g.
 * AAA_PROJECT_DOMAINS="01=Personal,02=Family". With none set, + New makes the
 * folder from the name alone (`garden-planner`); with some, the dialog asks
 * which one and the folder is `01--garden-planner`. Environment only.
 */
export const PROJECT_DOMAINS = (() => {
  const raw = env('AAA_PROJECT_DOMAINS');
  if (!raw) return [];
  const out = [];
  for (const part of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{1,3})\s*=\s*(.{1,40})$/.exec(part);
    if (!m) {
      CONFIG_ERRORS.push(`AAA_PROJECT_DOMAINS: "${part}" is not CODE=Label (e.g. 01=Personal).`);
      continue;
    }
    if (out.some(([d]) => d === m[1])) CONFIG_ERRORS.push(`AAA_PROJECT_DOMAINS: ${m[1]} is listed twice.`);
    else out.push([m[1], m[2].trim()]);
  }
  return out;
})();
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
// Learned "always add chats in this folder to that project" rules. App storage, not the workspace.
export const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
