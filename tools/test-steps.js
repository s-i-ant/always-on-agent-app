/*
 * Checks for Claude's Steps tools (v76): the operations behind mcp__steps__*,
 * above all that a done step never changes. Pure functions only; nothing
 * touches data/. Run with `node tools/test-steps.js`. Exits non-zero on the
 * first failure.
 */
import assert from 'node:assert/strict';

import {
  opAdd, opUpdate, opReplacePending, opRemove, opDone, formatSteps, StepError, STEPS_PROMPT,
  opDecideAdd, opDecideUpdate, opDecideWithdraw, opNoteAdd, opNoteRetract, formatAll,
} from '../lib/steps-tools.js';
import { parseTodoFile, replaceItems, withSection, serialiseTodoFile, listsOf } from '../lib/todos.js';

let n = 0;
function check(name, fn) { fn(); n += 1; console.log(`ok ${n} - ${name}`); }

const base = () => [
  { id: 'aaa1', text: 'Install', body: '```bash\nnpm i\n```', done: true, depth: 0, changed: null, by: null },
  { id: 'bbb2', text: 'Migrate', body: '', done: false, depth: 0, changed: null, by: null },
  { id: 'ccc3', text: 'Deploy', body: '', done: false, depth: 0, changed: null, by: null },
];
const refuses = (fn, re) => assert.throws(fn, (e) => e instanceof StepError && re.test(e.message));

check('add: appends by default, marked new; after an id inserts there', () => {
  const a = opAdd(base(), { steps: [{ title: 'Smoke test', body: 'curl it' }] });
  assert.deepEqual(a.map((x) => x.text), ['Install', 'Migrate', 'Deploy', 'Smoke test']);
  assert.equal(a[3].changed, 'new');
  assert.equal(a[3].body, 'curl it');
  const b = opAdd(base(), { after: 'bbb2', steps: [{ title: 'Seed' }] });
  assert.deepEqual(b.map((x) => x.text), ['Install', 'Migrate', 'Seed', 'Deploy']);
});

check('add: never above a done step', () => {
  const items = base();
  items[2].done = true;   // Deploy done, Migrate not
  refuses(() => opAdd(items, { after: 'aaa1', steps: [{ title: 'X' }] }), /after the last done step/);
});

check('add: refuses an empty title and an unknown id', () => {
  refuses(() => opAdd(base(), { steps: [{ title: '   ' }] }), /needs a title/);
  refuses(() => opAdd(base(), { after: 'zzz9', steps: [{ title: 'X' }] }), /No step with id/);
});

check('update: changes a pending step and marks it; refuses a done one', () => {
  const u = opUpdate(base(), { id: 'bbb2', body: 'run `migrate`' });
  assert.equal(u[1].body, 'run `migrate`');
  assert.equal(u[1].changed, 'edit');
  const same = base();
  assert.equal(opUpdate(same, { id: 'bbb2', title: 'Migrate' }), same, 'no change → same list, no mark');
  refuses(() => opUpdate(base(), { id: 'aaa1', title: 'Install v2' }), /is done/);
});

check('update: a new step stays "new" when edited again', () => {
  const a = opAdd(base(), { steps: [{ title: 'Smoke' }] });
  const id = 'tmp9';
  a[3].id = id;
  assert.equal(opUpdate(a, { id, body: 'x' })[3].changed, 'new');
});

check('replace_pending: done kept first; ids keep steps; differences marked; new ones new', () => {
  const r = opReplacePending(base(), { steps: [
    { id: 'ccc3', title: 'Deploy' },                       // kept, unchanged
    { title: 'Fix the env file', body: 'edit `.env`' },   // new
    { id: 'bbb2', title: 'Migrate (again)' },             // kept, changed
  ] });
  assert.deepEqual(r.map((x) => [x.text, x.id ?? null, x.changed, x.done]), [
    ['Install', 'aaa1', null, true],
    ['Deploy', 'ccc3', null, false],
    ['Fix the env file', null, 'new', false],
    ['Migrate (again)', 'bbb2', 'edit', false],
  ]);
});

check('replace_pending: naming a done step is refused; an empty list clears pending only', () => {
  refuses(() => opReplacePending(base(), { steps: [{ id: 'aaa1', title: 'Install' }] }), /is done/);
  assert.deepEqual(opReplacePending(base(), { steps: [] }).map((x) => x.id), ['aaa1']);
});

check('replace_pending: one id used twice becomes a new step the second time', () => {
  const r = opReplacePending(base(), { steps: [{ id: 'bbb2', title: 'Migrate' }, { id: 'bbb2', title: 'Migrate copy' }] });
  assert.equal(r[1].id, 'bbb2');
  assert.equal(r[2].id ?? null, null);
});

check('remove: pending only', () => {
  assert.deepEqual(opRemove(base(), { id: 'ccc3' }).map((x) => x.id), ['aaa1', 'bbb2']);
  refuses(() => opRemove(base(), { id: 'aaa1' }), /is done/);
});

check('done: Claude marks a step it did; already done is a no-op', () => {
  const d = opDone(base(), { id: 'bbb2' });
  assert.deepEqual([d[1].done, d[1].by], [true, 'claude']);
  const items = base();
  assert.equal(opDone(items, { id: 'aaa1' }), items);
});

check('format: counts, next step, ids, who did it, marks and bodies', () => {
  const items = base();
  items[2].changed = 'edit';
  const t = formatSteps(items, 'Steps for project Garden Planner');
  assert.match(t, /^Steps for project Garden Planner: 1 of 3 done\. Next: step 2 \(id bbb2\)\./);
  assert.match(t, /1\. \[x\] done by the user Install — id aaa1\n {3}```bash\n {3}npm i/);
  assert.match(t, /3\. \[ \] Deploy — id ccc3 \(changed, not yet seen by the user\)/);
  assert.equal(formatSteps([], 'Steps'), 'Steps: no steps yet.');
});

check('prompt names the tools it relies on', () => {
  for (const t of ['mcp__steps__add', 'mcp__steps__read', 'mcp__steps__replace_pending']) assert.ok(STEPS_PROMPT.includes(t), t);
});

/* ---------------- v98: decisions and heads-up ---------------- */

const opts = [{ label: 'Tabs', description: 'crowded' }, { label: 'One pane', description: 'tidy', recommended: true }];
const decided = () => [
  { id: 'dd01', question: 'Name', decided: true, answer: 'Heads-up', note: '', options: opts, context: '', blocks: '', changed: null },
  { id: 'dd02', question: 'Layout', decided: false, answer: '', note: '', options: opts, context: 'why', blocks: '', changed: null },
];

check('decide_add: recommended option first, marked new, carries its chat', () => {
  const a = opDecideAdd([], { question: 'Layout?', options: opts, from: 'chat-1' });
  assert.deepEqual(a[0].options.map((o) => o.label), ['One pane', 'Tabs']);
  assert.deepEqual([a[0].changed, a[0].decided, a[0].from], ['new', false, 'chat-1']);
});

check('decide_add: refuses no question, 1 or 5 options, two recommended', () => {
  refuses(() => opDecideAdd([], { question: ' ', options: opts }), /needs a question/);
  refuses(() => opDecideAdd([], { question: 'Q', options: [opts[0]] }), /2 to 4 options/);
  refuses(() => opDecideAdd([], { question: 'Q', options: [...opts, ...opts, opts[0]] }), /2 to 4 options/);
  refuses(() => opDecideAdd([], { question: 'Q', options: opts.map((o) => ({ ...o, recommended: true })) }), /at most one/);
});

check('decided items never change: update and withdraw refused; open ones change', () => {
  refuses(() => opDecideUpdate(decided(), { id: 'dd01', question: 'X' }), /is decided .*only the user can reopen/);
  refuses(() => opDecideWithdraw(decided(), { id: 'dd01' }), /is decided/);
  refuses(() => opDecideUpdate(decided(), { id: 'zz99' }), /No decision with id/);
  const u = opDecideUpdate(decided(), { id: 'dd02', context: 'new why' });
  assert.deepEqual([u[1].context, u[1].question, u[1].changed, u[1].options.length], ['new why', 'Layout', 'edit', 2]);
  assert.deepEqual(opDecideWithdraw(decided(), { id: 'dd02' }).map((d) => d.id), ['dd01']);
});

check('note_add / note_retract: kinds enforced; retract works seen or not', () => {
  const a = opNoteAdd([], { title: 'Not on WebKit', kind: 'unverified' });
  assert.deepEqual([a[0].kind, a[0].seen, a[0].changed], ['unverified', false, 'new']);
  refuses(() => opNoteAdd([], { title: 'x', kind: 'fyi' }), /Kind must be one of/);
  refuses(() => opNoteAdd([], { title: ' ', kind: 'risk' }), /needs a title/);
  const items = [{ id: 'nn01', title: 'a', seen: true, kind: 'risk' }, { id: 'nn02', title: 'b', seen: false, kind: 'limit' }];
  assert.deepEqual(opNoteRetract(items, { id: 'nn01' }).map((x) => x.id), ['nn02']);
  refuses(() => opNoteRetract(items, { id: 'zz99' }), /No heads-up with id/);
});

check('formatAll: Claude reads all three lists', () => {
  const t = formatAll({ steps: base(), decisions: decided(), notes: [{ id: 'nn01', title: 'Not on WebKit', kind: 'unverified', seen: false }] }, 'Steps');
  assert.match(t, /^Steps: 1 of 3 done/);
  assert.match(t, /Decisions: 1 waiting on the user, 1 decided\./);
  assert.match(t, /- \[decided: Heads-up\] Name — id dd01/);
  assert.match(t, /- \[open\] Layout — id dd02\n {3}· Tabs — crowded\n {3}· One pane \(recommended\) — tidy/);
  assert.match(t, /Heads-up: 1 \(1 not yet acknowledged\)\.\n- \[unverified\] Not on WebKit — id nn01/);
  assert.match(formatAll({}, 'Steps'), /Decisions: none\.\n\nHeads-up: none\./);
});

check('prompt names the decision and heads-up tools', () => {
  for (const t of ['mcp__steps__decide_add', 'mcp__steps__note_add', 'AskUserQuestion']) assert.ok(STEPS_PROMPT.includes(t), t);
});

check('1.0.1: a checklist inside a body stays body text, not extra steps', () => {
  const body = 'Check these:\n- [ ] one\n- [x] two\n  * [X] nested\n\n```bash\nls\n```';
  let parsed = parseTodoFile('');
  parsed = replaceItems(parsed, [{ text: 'Step A', done: false, depth: 0, id: 'aaa1', body }, { text: 'Step B', done: false, depth: 0, id: 'bbb2' }]);
  parsed = withSection(parsed, 'notes', [{ id: 'nn01', title: 'Note', kind: 'risk', detail: '- [ ] in a note' }]);
  parsed = withSection(parsed, 'decisions', [{ id: 'dd01', question: 'Pick', context: '- [ ] in a decision', options: [{ label: 'A' }] }]);
  const file = serialiseTodoFile({ id: 'chat-1', title: 'T', parsed, updated: '2026-12-01T00:00' });
  assert.doesNotMatch(file, /^\s*[-*+] \[[ xX]\] (one|two|nested|in a)/m, 'no body line reads as a checkbox in the file');
  const back = listsOf(parseTodoFile(file));
  assert.deepEqual(back.steps.map((x) => x.text), ['Step A', 'Step B']);
  assert.equal(back.steps[0].body, body, 'body round-trips exactly');
  assert.equal(back.notes.length, 1);
  assert.equal(back.notes[0].detail, '- [ ] in a note');
  assert.equal(back.decisions.length, 1);
  assert.equal(back.decisions[0].context, '- [ ] in a decision');
  const again = serialiseTodoFile({ id: 'chat-1', title: 'T', parsed: parseTodoFile(file), updated: '2026-12-01T00:00' });
  assert.equal(again, file, 'stable across a second write');
});

console.log(`\n${n} checks passed`);
