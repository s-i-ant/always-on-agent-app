/*
 * Checks for public/folder.js, the chat-folder inference.
 * Run with `node tools/test-folder.js`. Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict';

import { folderMatchers, inferFolder } from '../public/folder.js';

const m = folderMatchers('/home/user/My Workspace', { areas: ['projects', 'projects-archive'], skip: ['uploads'] });
const off = folderMatchers('/home/user/My Workspace', { skip: ['uploads'] });
const chat = (...inputs) => [{ role: 'assistant', tools: inputs.map((input) => ({ name: 'Bash', input })) }];
let n = 0;
function check(name, fn) { fn(); n += 1; console.log(`ok ${n} - ${name}`); }

check('project outside the workspace, via ~ and absolute home paths', () => {
  assert.equal(inferFolder(chat('cd ~/projects/garden-planner && make', '/home/user/projects/garden-planner/app.py',
    'cd ~/projects/garden-planner/backend; pytest'), m), '~/projects/garden-planner');
});
check('project area keeps two levels; absolute, ~ and relative forms agree', () => {
  assert.equal(inferFolder(chat('/home/user/My Workspace/projects/garden-planner/CLAUDE.md',
    '~/My Workspace/projects/garden-planner/Tracker.md', 'grep x projects/garden-planner/notes.md'), m), 'projects/garden-planner');
});
check('workspace paths are never counted as a home folder', () => {
  assert.equal(inferFolder(chat('/home/user/My Workspace/notes/a.md', '/home/user/My Workspace/notes/b.md',
    '/home/user/My Workspace/notes/c.md'), m), 'notes');
});
check('the upload folder and dot-folders are not projects', () => {
  assert.equal(inferFolder(chat('/home/user/My Workspace/uploads/a.md', '~/My Workspace/uploads/b.md', '/home/user/My Workspace/uploads/c.md',
    '~/.claude/x', '~/.claude/y', '~/.local/bin/z'), m), null);
});
check('fewer than three mentions is a passing reference', () => {
  assert.equal(inferFolder(chat('cd ~/projects/garden-planner', 'ls ~/projects/garden-planner'), m), null);
});
check('one vote per tool call, however often it repeats a path', () => {
  const msgs = chat('cd ~/projects/a; ls ~/projects/a; cat ~/projects/a/x; cat ~/projects/a/y', 'ls ~/projects/b',
    'ls ~/projects/b', 'ls ~/projects/b');
  assert.equal(inferFolder(msgs, m), '~/projects/b');
});
check('live tools use the full input over the short label', () => {
  const msgs = [{ tools: [1, 2, 3].map(() => ({ input: 'cd …', full: 'cd ~/projects/full && ls' })) }];
  assert.equal(inferFolder(msgs, m), '~/projects/full');
});
check('a top-level note in a project area is not a project', () => {
  assert.equal(inferFolder(chat('projects/README.md', 'projects/README.md', 'projects/README.md'), m), null);
});
check('folder names with spaces: file-tool paths, quoted and escaped shell paths', () => {
  const sp = 'Contractor Agreement Review';
  const msgs = [{ tools: [
    { name: 'Read', input: `/home/user/My Workspace/projects/${sp}/CLAUDE.md` },
    { name: 'Bash', input: `cat "projects/${sp}/notes.md"` },
    { name: 'Bash', input: String.raw`ls ~/My\ Workspace/projects/Contractor\ Agreement\ Review/` },
  ] }];
  assert.equal(inferFolder(msgs, m), `projects/${sp}`);
});
check('live file tools: spaces in the path line count, spaces in the body do not', () => {
  const full = 'file_path: /home/user/My Workspace/projects/A B/x.md\ncontent: see projects/c d/y';
  const msgs = [{ tools: [1, 2, 3].map(() => ({ name: 'Write', input: '…', full })) }];
  assert.equal(inferFolder(msgs, m), 'projects/A B');
  const body = [{ tools: [1, 2, 3].map(() => ({ name: 'Write', input: '…', full: 'file_path: /tmp/x\ncontent: projects/c d/y' })) }];
  assert.equal(inferFolder(body, m), 'projects/c');
});
check('unquoted shell paths never merge across a space', () => {
  const msgs = chat('cat projects/garden-planner/a.md projects/van-fitout/b.md', 'ls projects/garden-planner/x',
    'grep y projects/garden-planner/z');
  assert.equal(inferFolder(msgs, m), 'projects/garden-planner');
});
check('a relative path inside a quoted sentence still counts', () => {
  assert.equal(inferFolder(chat('echo "see projects/garden-planner/a"', 'echo "see projects/garden-planner/b"',
    'echo "see projects/garden-planner/c"'), m), 'projects/garden-planner');
});
check('Projects off: no project areas, so a project folder is just its top folder', () => {
  assert.equal(inferFolder(chat('/home/user/My Workspace/projects/garden-planner/a.md', '/home/user/My Workspace/projects/garden-planner/b.md',
    '/home/user/My Workspace/projects/garden-planner/c.md'), off), 'projects');
});
check('Projects off: relative paths are not counted at all', () => {
  assert.equal(inferFolder(chat('cat projects/garden-planner/a', 'ls projects/garden-planner/x', 'grep y projects/garden-planner/z'), off), null);
});
check('an area whose name starts with another area\'s name', () => {
  assert.equal(inferFolder(chat('cat projects-archive/old/a', 'ls projects-archive/old/x', 'grep y projects-archive/old/z'), m),
    'projects-archive/old');
});
check('only the configured areas count as relative paths', () => {
  assert.equal(inferFolder(chat('cat src/app/a.js', 'ls src/app', 'grep y src/app/z'), m), null);
});
console.log(`\nall ${n} checks passed`);
