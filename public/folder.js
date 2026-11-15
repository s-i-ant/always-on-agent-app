/*
 * Which folder a chat is working in, inferred from its tool calls.
 *
 * Every chat runs from the workspace root, so there is no real working
 * directory to show. Instead: count the folders each tool call names (file paths, `cd`
 * targets, globs) and take the one named most. Pure, so it is testable in Node
 * (`tools/test-folder.js`).
 *
 * Folder keys:
 * - Inside the workspace: `projects/garden-planner` for the project areas (the projects
 *   and archive folders, when Projects is on); the top folder alone elsewhere
 *   (`notes`). Skipped folders (the upload folder) are not counted: they hold
 *   loose files for every chat, so a chat that saves one upload would
 *   otherwise read as "in uploads".
 *   Relative paths are only recognised under the project areas; elsewhere a
 *   relative `a/b` is too often not a workspace folder at all.
 * - Outside it, under the home directory: `~/projects/garden-planner` (two levels).
 *   Dot-folders (`~/.claude`) are tooling, not projects, and are skipped.
 *
 * Folder names may contain spaces ("projects/Contractor Agreement ..."). A
 * space counts as part of a name only where it would in the tool itself: in a
 * file tool's path argument, or inside quotes or after `\` in a shell command.
 * Those spaces are swapped for a placeholder before matching, so the name
 * pattern can stay space-free and `cat projects/a/x projects/b/y` is still
 * two folders.
 */

const MIN_HITS = 3;   // fewer than this is a passing reference, not where the chat works

const SEG = String.raw`[^/\s'"\\;:|&<>(){}\`*?]+`;
const SP = '\uE000';   // a space that belongs to a name (see above)
// Tools whose short label is a bare path or glob, so every space in it is literal.
const PATH_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS']);
// Argument lines in a live tool's `full` text ("file_path: /a b/c") that hold a path.
const PATH_LINE = /^((?:file_path|notebook_path|path): )(.*)$/gm;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Escape for a regex, letting each space match either form. */
function escapePath(s) {
  return escapeRe(s).replace(/ /g, `[ ${SP}]`);
}

const keep = (s) => s.replace(/ /g, SP);

/** Mark the spaces in `text` that are part of a name. */
export function protectSpaces(text, wholeIsPath) {
  if (wholeIsPath) return keep(text);
  return text
    .replace(PATH_LINE, (_, k, v) => k + keep(v))
    .replace(/\\ /g, SP)
    .replace(/"[^"\n]*"|'[^'\n]*'/g, keep);
}

/**
 * Build the matchers once per workspace and settings. `workspaceDir` is
 * absolute, e.g. `/home/you/workspace`. `areas` are the top folders whose
 * subfolders are projects (two-level keys); `skip` are top folders never
 * counted.
 */
export function folderMatchers(workspaceDir, { areas = [], skip = [] } = {}) {
  const name = workspaceDir.split('/').filter(Boolean).pop() ?? '';
  const home = workspaceDir.split('/').slice(0, 3).join('/'); // /home/<user>
  const wsRe = new RegExp(
    String.raw`(?:${escapePath(workspaceDir)}|~/${escapePath(name)})/(${SEG})(?:/(${SEG}))?`, 'g');
  // Relative paths under a project area, as Claude writes them when cwd is the workspace root.
  const relRe = areas.length
    // Longest first, and the name must end there: `projects` must not match the
    // start of `projects-archive/x`.
    ? new RegExp(String.raw`(?:^|[\s"'(=${SP}])(${[...areas].sort((x, y) => y.length - x.length).map(escapePath).join('|')})(?![^/\s"'])(?:/(${SEG}))?`, 'g')
    : null;
  const homeRe = new RegExp(
    String.raw`(?:${escapePath(home)}|~)/(?!${escapePath(name)}/)([^./\s'"\\;:|&<>(){}\`*?][^/\s'"\\;:|&<>(){}\`*?]*)/(${SEG})`, 'g');
  return { wsRe, relRe, homeRe, areas: new Set(areas), skip: new Set(skip) };
}

const unkeep = (s) => s.replaceAll(SP, ' ');

function wsKey(top, sub, m) {
  if (!top) return null;
  const t = unkeep(top);
  if (m.skip.has(t)) return null;
  if (m.areas.has(t)) return sub && !sub.endsWith('.md') ? unkeep(`${top}/${sub}`) : null;
  return t;
}

/** Count folder references in one tool's input text into `counts`. */
export function countFolders(text, m, counts) {
  if (!text) return;
  const seen = new Set();   // one vote per folder per tool call
  const add = (key) => { if (key && !seen.has(key)) { seen.add(key); counts.set(key, (counts.get(key) ?? 0) + 1); } };
  // The workspace pattern runs first and its matches are blanked, so the home
  // pattern can't also count `/home/you/workspace/...` as `~/workspace`.
  const rest = text.replace(m.wsRe, (_, top, sub) => { add(wsKey(top, sub, m)); return ' '; });
  if (m.relRe) for (const [, top, sub] of rest.matchAll(m.relRe)) add(wsKey(top, sub, m));
  for (const [, a, b] of rest.matchAll(m.homeRe)) add(unkeep(`~/${a}/${b}`));
}

/**
 * The chat's folder, or null when nothing is named often enough. `messages`
 * are the client's message objects; tools carry `full` while live and only
 * the short `input` label once reloaded, which is enough: a path or a leading
 * `cd` survives the truncation.
 */
export function inferFolder(messages, matchers) {
  const counts = new Map();
  for (const msg of messages) {
    for (const t of msg.tools ?? []) {
      const text = t.full || t.input;
      if (text) countFolders(protectSpaces(text, !t.full && PATH_TOOLS.has(t.name)), matchers, counts);
    }
  }
  let best = null;
  let bestN = 0;
  for (const [key, n] of counts) {
    if (n > bestN) { best = key; bestN = n; }
  }
  return bestN >= MIN_HITS ? best : null;
}
