/**
 * Slash command catalogue.
 *
 * Static, from the Claude Code commands reference, because the list only
 * changes when Claude Code ships a release — and a static list means the menu
 * works on a cold install rather than waiting for a `system/init` event to
 * populate a cache.
 *
 * Only commands that do something useful in a one-shot `claude -p` run are
 * listed. Anything that manipulates interactive session state (/clear,
 * /compact, /resume, /model, /config …) is deliberately absent: `-p` accepts
 * them but there is no ongoing session for them to act on. Model switching is
 * in Settings instead.
 *
 * Commands discovered at runtime from init events are merged on top, so
 * personal and project skills appear too — those simply have no description.
 */
export const STATIC_COMMANDS = [
  // Bundled skills — the main reason to reach for a slash command from a phone.
  { name: 'code-review', desc: 'Review a diff or PR for bugs and cleanups' },
  { name: 'security-review', desc: 'Check the diff for security vulnerabilities' },
  { name: 'simplify', desc: 'Suggest cleanups without making changes' },
  { name: 'verify', desc: 'Verify that code meets requirements' },
  { name: 'debug', desc: 'Enable debug logging and troubleshoot issues' },
  { name: 'deep-research', desc: 'Fan out web searches and synthesise a cited report' },
  { name: 'batch', desc: 'Orchestrate large-scale changes across a codebase' },
  { name: 'dataviz', desc: 'Design guidance for charts and dashboards' },
  { name: 'claude-api', desc: 'Load Claude API reference material' },
  { name: 'design-sync', desc: "Upload the repo's React design system to Claude Design" },
  { name: 'doctor', desc: 'Run a setup checkup and fix issues' },
  { name: 'fewer-permission-prompts', desc: 'Add an allowlist to reduce permission prompts' },
  { name: 'playwright-cli', desc: 'Drive a browser to test or scrape a page' },
  { name: 'update-config', desc: 'Change settings.json — permissions, env vars, hooks' },
  { name: 'run', desc: 'Launch this project and confirm a change works' },
  { name: 'design', desc: 'Design guidance for UI work' },

  // One-shot commands that still make sense without an interactive session.
  { name: 'init', desc: 'Initialise the project with a CLAUDE.md guide' },
  // Verified working under `claude -p` on 2026-09-02: /context returned a real
  // token breakdown, /recap correctly reported an empty session. These were
  // previously excluded on the assumption that they needed interactive state.
  { name: 'context', desc: 'Show token usage for this conversation' },
  { name: 'recap', desc: 'Summarise the conversation so far' },
  { name: 'insights', desc: 'Surface patterns from recent sessions' },
  { name: 'usage', desc: 'Show plan usage and limits' },
  { name: 'list-agents', desc: 'List the agents available to this session' },
];

/**
 * Runtime-discovered names that are pointless in a one-shot run: they act on
 * interactive session state that does not exist here.
 */
export const NOT_APPLICABLE = new Set([
  'add-dir', 'advisor', 'agents', 'artifacts', 'auto-mode-setup', 'autocompact',
  'autofix-pr', 'background', 'branch', 'btw', 'bug', 'cd', 'chrome', 'clear',
  'color', 'compact', 'config', 'copy', 'cost', 'desktop', 'diff',
  'effort', 'exit', 'fast', 'feedback', 'focus', 'fork', 'goal', 'heapdump',
  'help', 'hooks', 'ide', 'import', 'install-github-app',
  'install-slack-app', 'keybindings', 'keybindings-help',   'login', 'logout', 'loop', 'mcp', 'mobile', 'model', 'passes', 'permissions',
  'plan', 'plugin', 'powerup', 'privacy-settings', 'quit', 'radio',
  'rate-limit-options', 'reload-plugins', 'reload-skills',
  'remote-control', 'rename', 'resume', 'rewind', 'status', 'statusline',
  'tasks', 'teleport', 'terminal-setup', 'theme', 'upgrade',   'usage-credits', 'extra-usage', 'version', 'vim', 'design-login',
  'design-consent', 'design-revoke', '__remote-workflow',
  'workflow-launch-exec', 'team-onboarding', 'schedule',
]);

/**
 * The static catalogue plus anything seen at runtime, deduplicated.
 * Documented commands keep their description and sort first.
 */
export function allCommands(discovered = []) {
  const out = new Map();
  for (const c of STATIC_COMMANDS) out.set(c.name, { ...c, known: true });
  for (const name of discovered) {
    if (NOT_APPLICABLE.has(name) || out.has(name)) continue;
    out.set(name, { name, desc: '', known: false });
  }
  return [...out.values()];
}
