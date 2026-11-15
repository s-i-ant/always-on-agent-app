import { query } from '@anthropic-ai/claude-agent-sdk';

import { CLAUDE_BIN, DATA_DIR } from '../config.js';
import {
  getSessionMeta, setSessionMeta, titleSource, substantiveText,
} from './sessions.js';

/*
 * Friendly default chat names.
 *
 * The raw first message makes a poor title: an interrupted "@ac" became one
 * chat's name, and Claude Code's own `ai-title` for the same chat was
 * a bare folder path — it titles once, from the same first message, and never
 * revisits. So a small model names the chat from its opening exchange, and the
 * result is kept as `autoTitle` in our sidecar, apart from the user's `name`.
 * Clearing a custom name therefore falls back to this, never to a transcript
 * record our own renames may have written.
 *
 * Named twice: after the first turn, and once more at the third, which rescues
 * chats whose opening said little. A custom name stops both.
 */

const RETITLE_AT = 3;
const TIMEOUT_MS = 60_000;
const inFlight = new Set();

const PROMPT = `Name this chat in 3 to 6 words, Title Case, no punctuation.
Describe the task or topic, not the greeting. Ignore file paths, @-mentions and slash commands.
Reply with the name only.`;

/**
 * Turn the model's reply into a usable title, or null.
 * Exported for the test harness.
 */
export function sanitiseTitle(raw) {
  let t = String(raw ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  t = t.replace(/^(title|name)\s*:\s*/i, '')
    .replace(/^[#*_`"'“”‘’\s]+|[*_`"'“”‘’\s]+$/g, '')
    .replace(/[.!?:;,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  const words = t.split(' ');
  if (words.length > 8) t = words.slice(0, 6).join(' ');
  if (t.length > 60) t = t.slice(0, 60).replace(/\s+\S*$/, '');
  return t || null;
}

function excerpt(messages) {
  const humans = messages
    .filter((m) => m.role === 'user')
    .map((m) => ({ text: substantiveText(m.text) }))
    .filter((m) => m.text)
    .slice(0, 3);
  const reply = messages.find((m) => m.role === 'assistant' && m.text);
  const cut = (s) => (s.length > 600 ? `${s.slice(0, 600)}…` : s);
  const parts = humans.map((m, i) => `User message ${i + 1}:\n${cut(m.text)}`);
  if (reply) parts.splice(1, 0, `Assistant reply:\n${cut(reply.text)}`);
  return parts.join('\n\n');
}

function cleanEnv() {
  // Same stripping as lib/models.js: a server launched from inside Claude Code
  // must not hand its own session variables to the child.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_')) delete env[key];
  }
  return env;
}

/**
 * One cheap, isolated model call. `persistSession: false` is what keeps it
 * from writing a transcript — with the default, every title would appear in
 * the chat list as a chat of its own. `settingSources: []` skips CLAUDE.md and
 * settings, which this call does not need, and `tools: []` leaves nothing to
 * call. The cwd is our data dir, never the workspace.
 */
export async function generateTitle(messages) {
  const text = excerpt(messages);
  if (!text) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  let out = '';
  try {
    const q = query({
      prompt: `${PROMPT}\n\n<chat>\n${text}\n</chat>`,
      options: {
        cwd: DATA_DIR,
        model: 'haiku',
        tools: [],
        maxTurns: 1,
        persistSession: false,
        settingSources: [],
        pathToClaudeCodeExecutable: CLAUDE_BIN,
        env: cleanEnv(),
        abortController: abort,
      },
    });
    for await (const msg of q) {
      if (msg.type === 'result' && typeof msg.result === 'string') out = msg.result;
    }
  } finally {
    clearTimeout(timer);
  }
  return sanitiseTitle(out);
}

/**
 * Name a chat if it is due. Fire-and-forget: never awaited by a request, and
 * every failure is logged and swallowed — the fallback title stands.
 */
export function maybeAutoTitle(id) {
  if (!id || inFlight.has(id)) return;
  inFlight.add(id);
  (async () => {
    const meta = (await getSessionMeta(id)) ?? {};
    if (meta.name) return;
    const src = await titleSource(id);
    if (!src || src.agent) return;
    const turns = src.messages.filter((m) => m.role === 'user' && substantiveText(m.text)).length;
    if (!turns) return;
    const due = !meta.autoTitle || ((meta.autoTitleTurns ?? 0) < RETITLE_AT && turns >= RETITLE_AT);
    if (!due) return;
    const title = await generateTitle(src.messages);
    if (!title) return;
    // A rename may have landed while the model was thinking; it wins.
    const now = (await getSessionMeta(id)) ?? {};
    if (now.name) return;
    await setSessionMeta(id, { autoTitle: title, autoTitleTurns: turns });
  })()
    .catch((err) => console.warn(`[titles] ${id}: ${err?.message ?? err}`))
    .finally(() => inFlight.delete(id));
}
