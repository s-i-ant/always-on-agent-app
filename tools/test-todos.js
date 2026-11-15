/*
 * Checks for the chat task-list format and the client's pure helpers.
 * No test framework in this project; run with `node tools/test-todos.js`.
 * Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict';

import { parseTodoFile, itemsOf, replaceItems, serialiseTodoFile, listIdFor, isListId, humanEdits,
  splitDecision, joinDecision, listsOf, withSection as withSectionRaw, applyDecision, applyNoteSeen, assignIds } from '../lib/todos.js';
import { sanitiseTitle } from '../lib/titles.js';
import { cleanFirstMessage } from '../lib/sessions.js';
import { todoAttachBlock, planProgress, moveItem, remapKeys } from '../public/todos.js';

let n = 0;
function check(name, fn) {
  fn();
  n += 1;
  console.log(`ok ${n} - ${name}`);
}

const ID = 'faee7376-fdc2-416d-8e1d-179e67035a9f';
const UPDATED = '2026-10-01T16:40:00+09:30';
const claude = { items: [
  { id: '1', subject: 'Server', status: 'completed' },
  { id: '2', subject: 'Client', status: 'in_progress' },
] };

check('round trip is stable', () => {
  const parsed = replaceItems(parseTodoFile(''), [
    { text: 'First', done: false }, { text: 'Second', done: true, depth: 1 },
  ]);
  const text = serialiseTodoFile({ id: ID, title: 'In-chat tasks', parsed, claude, updated: UPDATED });
  const again = serialiseTodoFile({ id: ID, title: 'In-chat tasks', parsed: parseTodoFile(text), claude, updated: UPDATED });
  assert.equal(again, text);
  assert.match(text, /^---\nsession: faee7376/);
  assert.match(text, /## Steps\n- \[ \] First\n  - \[x\] Second\n/);   // v76: was "## My tasks"
  assert.match(text, /## Claude's plan\n<!--[^\n]*-->\n- \[x\] Server\n- \[ \] Client \*\(in progress\)\*/);
});

check('hand edits: notes, nesting, CRLF, extra sections, edited plan section', () => {
  const hand = [
    '---', 'session: x', '---', '# Tasks — old title', '', 'Intro line I wrote.', '',
    '## My tasks', '- [ ] Alpha', '  a note under alpha', '\t- [X] Nested', '* [ ] Star bullet', '',
    "## Claude's plan", '- [x] I ticked this by hand',
    '## Links', '- [[some note]]',
  ].join('\r\n');
  const p = parseTodoFile(hand);
  assert.deepEqual(itemsOf(p).map((i) => [i.text, i.done, i.depth]),
    [['Alpha', false, 0], ['Nested', true, 1], ['Star bullet', false, 0]]);
  assert.deepEqual(p.head, ['Intro line I wrote.']);
  assert.equal(p.other.length, 1);
  const out = serialiseTodoFile({ id: ID, title: 'New', parsed: p, claude, updated: UPDATED });
  assert.ok(out.includes('a note under alpha'), 'note kept');
  assert.ok(out.includes('Intro line I wrote.'), 'preamble kept');
  assert.ok(out.includes('## Links\n- [[some note]]'), 'other section kept');
  assert.ok(!out.includes('ticked this by hand'), 'Claude section regenerated');
  assert.ok(!out.includes('\r'), 'CRLF normalised');
});

check('bare checkbox file reads as My tasks', () => {
  const p = parseTodoFile('- [ ] one\n- [x] two\n');
  assert.deepEqual(itemsOf(p).map((i) => i.text), ['one', 'two']);
});

check('file with headings but no My tasks section', () => {
  const p = parseTodoFile('## Notes\nsomething\n');
  assert.equal(itemsOf(p).length, 0);
  assert.equal(p.other[0].heading, '## Notes');
});

check('notes travel with their task on reorder; orphans are kept', () => {
  const p = parseTodoFile('## My tasks\n- [ ] A\n  note A\n- [ ] B\n  note B\n');
  const [a, b] = itemsOf(p);
  const swapped = replaceItems(p, [b, a]);
  const lines = serialiseTodoFile({ id: ID, title: 't', parsed: swapped, claude: null, updated: UPDATED });
  assert.match(lines, /- \[ \] B\n {2}note B\n- \[ \] A\n {2}note A/);
  const dropped = replaceItems(p, [b]);
  const out = serialiseTodoFile({ id: ID, title: 't', parsed: dropped, claude: null, updated: UPDATED });
  assert.ok(out.includes('note A'), 'note of a deleted task is not lost');
});

check('v76: step ids and marks round-trip in a trailing comment', () => {
  const p = replaceItems(parseTodoFile(''), [
    { text: 'Install', done: true, id: 'ab12', by: 'claude' },
    { text: 'Migrate', done: false, id: 'cd34', changed: 'edit' },
    { text: 'Deploy', done: false, id: 'BAD ID', changed: 'bogus' },
  ]);
  const text = serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: null, updated: UPDATED });
  assert.match(text, /- \[x\] Install <!-- step id=ab12 by=claude -->/);
  assert.match(text, /- \[ \] Migrate <!-- step id=cd34 changed=edit -->/);
  assert.match(text, /- \[ \] Deploy\n/, 'invalid id and mark dropped');
  const back = itemsOf(parseTodoFile(text));
  assert.deepEqual(back.map((i) => [i.text, i.id, i.changed, i.by]),
    [['Install', 'ab12', null, 'claude'], ['Migrate', 'cd34', 'edit', null], ['Deploy', null, null, null]]);
});

check('v76: bodies are the indented lines under a step, Markdown and all', () => {
  const body = 'Run this:\n\n```bash\nnpm install\n  --save\n```';
  const p = replaceItems(parseTodoFile(''), [{ text: 'Install', id: 'ab12', body, depth: 0 }, { text: 'Next', id: 'cd34' }]);
  const text = serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: null, updated: UPDATED });
  assert.ok(text.includes('- [ ] Install <!-- step id=ab12 -->\n  Run this:\n\n  ```bash\n  npm install\n    --save\n  ```\n- [ ] Next'));
  const [a, b] = itemsOf(parseTodoFile(text));
  assert.equal(a.body, body, 'body comes back exactly');
  assert.equal(b.body, '');
  // A v57 note under a task is now its body.
  assert.equal(itemsOf(parseTodoFile('## My tasks\n- [ ] A\n  note A\n'))[0].body, 'note A');
});

check('v76: a supplied body replaces the old lines; no body keeps them', () => {
  const p = parseTodoFile('## Steps\n- [ ] A <!-- step id=aaa1 -->\n  old body\n');
  const [a] = itemsOf(p);
  const kept = serialiseTodoFile({ id: ID, title: 't', parsed: replaceItems(p, [{ ...a, body: undefined }].map(({ body, ...x }) => x)), claude: null, updated: UPDATED });
  assert.ok(kept.includes('  old body'));
  const swapped = serialiseTodoFile({ id: ID, title: 't', parsed: replaceItems(p, [{ ...a, body: 'new body' }]), claude: null, updated: UPDATED });
  assert.ok(swapped.includes('  new body') && !swapped.includes('old body'));
});

check('v76: a title cannot smuggle in step metadata', () => {
  const [i] = itemsOf(replaceItems(parseTodoFile(''), [{ text: 'Do it <!-- step id=zzz9 by=claude -->' }]));
  assert.equal(i.by, null);
  assert.ok(!i.text.includes('<!--'));
});

check('v76: which list a chat uses', () => {
  const sid = 'aaaaaaaa-1111';
  assert.equal(listIdFor(sid, null), sid);
  assert.equal(listIdFor(sid, { project: '04--garden-planner' }), 'project--04--garden-planner');
  assert.equal(listIdFor(sid, { steps: 'bbbbbbbb-2222' }), 'bbbbbbbb-2222');
  assert.equal(listIdFor(sid, { project: 'P', steps: 'bbbbbbbb-2222' }), 'project--P', 'project wins');
  assert.equal(listIdFor(sid, { steps: '../etc' }), sid, 'bad inherited id ignored');
  assert.equal(listIdFor(sid, { steps: sid }), sid);
  assert.ok(isListId('project--Contractor Review'));
  assert.ok(!isListId('project--../x'));
});

check('v76: human edits clear marks; a ticked step is the human\'s', () => {
  const before = [
    { id: 'a1a1', text: 'A', body: '', done: false, changed: 'new', by: null },
    { id: 'b2b2', text: 'B', body: 'x', done: false, changed: 'edit', by: null },
    { id: 'c3c3', text: 'C', body: '', done: true, changed: null, by: 'claude' },
  ];
  const out = humanEdits(before, [
    { id: 'a1a1', text: 'A', done: true, changed: 'new' },                 // ticked
    { id: 'b2b2', text: 'B', done: false },                                // untouched: mark kept
    { id: 'c3c3', text: 'C', done: true, by: 'claude' },                   // still done by Claude
  ]);
  assert.deepEqual(out.map((i) => [i.changed ?? null, i.by]), [[null, null], ['edit', null], [null, 'claude']]);
  const edited = humanEdits(before, [{ id: 'b2b2', text: 'B2', done: false }]);
  assert.equal(edited[0].changed, null, 'editing clears the mark');
});

check('item text is cleaned and bounded', () => {
  const p = replaceItems(parseTodoFile(''), [{ text: '  multi\nline  ' }, { text: '   ' }, { text: 'x'.repeat(900) }]);
  const items = itemsOf(p);
  assert.equal(items.length, 2);
  assert.equal(items[0].text, 'multi line');
  assert.equal(items[1].text.length, 500);
});

check('title sanitiser', () => {
  assert.equal(sanitiseTitle('"In-Chat Task List."'), 'In-Chat Task List');
  assert.equal(sanitiseTitle('Title: Contractor Rates\nmore'), 'Contractor Rates');
  assert.equal(sanitiseTitle('**Bold Name**'), 'Bold Name');
  assert.equal(sanitiseTitle(''), null);
  assert.ok(sanitiseTitle('word '.repeat(20)).split(' ').length <= 6);
});

check('fallback title skips mentions, commands and attachment blocks', () => {
  assert.equal(cleanFirstMessage([
    { role: 'user', text: '@ac' },
    { role: 'user', text: '@projects/app' },
    { role: 'user', text: '@projects/app-name\n\nFeature request, to do list' },
  ]), 'Feature request, to do list');
  assert.equal(cleanFirstMessage([{ role: 'user', text: 'Fix this\n\nAttached files (read these from the workspace):\n- uploads/a.png' }]), 'Fix this');
  assert.equal(cleanFirstMessage([{ role: 'user', text: 'Fix that\n\nAttached files (read these from the workspace):\n- uploads/a.png' }]), 'Fix that');
  assert.equal(cleanFirstMessage([{ role: 'user', text: 'My open tasks for this chat (my goals…):\n- a' }]), null);
  assert.equal(cleanFirstMessage([{ role: 'user', text: '/review' }]), null);
});

check('client: attach block lists open tasks only, with nesting', () => {
  const block = todoAttachBlock([{ text: 'a', done: false }, { text: 'b', done: true }, { text: 'c', done: false, depth: 1 }]);
  assert.match(block, /^My open tasks for this chat/);
  assert.ok(block.endsWith('- a\n  - c'));
  assert.equal(todoAttachBlock([{ text: 'b', done: true }]), '');
});

check('client: plan progress, move, remap keys', () => {
  assert.deepEqual(planProgress(claude.items), { done: 1, total: 2, current: claude.items[1] });
  assert.deepEqual(moveItem([1, 2, 3], 0, 2), [2, 3, 1]);
  assert.deepEqual(moveItem([1, 2, 3], 2, 0), [3, 1, 2]);
  const fresh = [{ key: 0, text: 'A' }, { key: 2, text: 'B' }];
  assert.deepEqual(remapKeys([{ key: 5, text: 'B' }, { key: 9, text: 'Z' }, { key: null, text: 'new' }], fresh)
    .map((i) => i.key), [2, null, null]);
});

/* ---------------- v98: decisions and heads-up ---------------- */

// As every real write does (mutateSection → assignIds).
const withSection = (p, sec, items) => assignIds(withSectionRaw(p, sec, items));

const DEC = {
  question: 'Inspector layout', decided: false, changed: 'new', from: ID,
  context: 'The pane is cramped at 390.\n\nEither works.', blocks: 'the pane build',
  options: [{ label: 'One pane', description: 'three sections', recommended: true }, { label: 'Three tabs', description: 'five tabs' }],
};

check('decisions and heads-up: written only when present, round trip stable, steps untouched', () => {
  const steps = replaceItems(parseTodoFile(''), [{ text: 'Install', id: 'ab12' }]);
  const plain = serialiseTodoFile({ id: ID, title: 't', parsed: steps, claude: undefined, updated: UPDATED });
  assert.doesNotMatch(plain, /## Decisions|## Heads-up/);
  let p = withSection(steps, 'decisions', [DEC]);
  p = withSection(p, 'notes', [{ title: 'Not checked on WebKit', detail: 'No WebKit here.', kind: 'unverified', seen: false, changed: 'new' }]);
  const text = serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: undefined, updated: UPDATED });
  // Decisions above Steps, Heads-up below, as in the pane.
  assert.ok(text.indexOf('## Decisions') < text.indexOf('## Steps') && text.indexOf('## Steps') < text.indexOf('## Heads-up'));
  assert.match(text, /- \[ \] Inspector layout <!-- decision id=\w+ changed=new from=faee7376-fdc2-416d-8e1d-179e67035a9f -->/);
  assert.match(text, /\n {2}1\. \*\*One pane\*\* \(recommended\) — three sections\n {2}2\. \*\*Three tabs\*\* — five tabs/);
  assert.match(text, /- \[ \] Not checked on WebKit <!-- note id=\w+ changed=new kind=unverified -->/);
  const back = parseTodoFile(text);
  assert.equal(serialiseTodoFile({ id: ID, title: 't', parsed: back, claude: undefined, updated: UPDATED }), text);
  const l = listsOf(back);
  assert.deepEqual(l.steps.map((x) => x.text), ['Install']);
  assert.equal(l.decisions[0].question, 'Inspector layout');
  assert.equal(l.decisions[0].from, ID);
  assert.equal(l.decisions[0].context, 'The pane is cramped at 390.\n\nEither works.');
  assert.equal(l.decisions[0].blocks, 'the pane build');
  assert.deepEqual(l.decisions[0].options.map((o) => [o.label, o.recommended]), [['One pane', true], ['Three tabs', false]]);
  assert.deepEqual([l.notes[0].kind, l.notes[0].seen, l.notes[0].detail], ['unverified', false, 'No WebKit here.']);
  // Ids are one space across sections.
  const ids = [...l.steps, ...l.decisions, ...l.notes].map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length);
});

check('decisions: answer, note and reopen; unknown id or empty answer refused', () => {
  const p = withSection(parseTodoFile(''), 'decisions', [DEC]);
  const items = listsOf(replaceItems(p, [])).decisions;
  const [d] = listsOf(parseTodoFile(serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: undefined, updated: UPDATED }))).decisions;
  assert.equal(applyDecision(items, 'nope', { answer: 'x' }), null);
  assert.equal(applyDecision([d], d.id, { answer: '  ' }), null);
  const done = applyDecision([d], d.id, { answer: 'One pane', note: 'keep it tidy' });
  assert.deepEqual([done[0].decided, done[0].answer, done[0].note, done[0].changed, done[0].unheard], [true, 'One pane', 'keep it tidy', null, true]);
  const text = serialiseTodoFile({ id: ID, title: 't', parsed: withSection(parseTodoFile(''), 'decisions', done), claude: undefined, updated: UPDATED });
  assert.match(text, /- \[x\] Inspector layout <!-- decision id=\w+ from=\S+ unheard=1 -->/);
  assert.equal(listsOf(parseTodoFile(text)).decisions[0].unheard, true);
  const heard = applyDecision(done, d.id, { heard: true });
  assert.equal(heard[0].unheard, false);
  assert.equal(applyDecision(heard, d.id, { heard: true }), heard);   // already heard: no change
  assert.match(text, /\n {2}Decided: One pane\n {2}Note: keep it tidy/);
  const re = applyDecision(done, d.id, { reopen: true });
  assert.deepEqual([re[0].decided, re[0].answer, re[0].note, re[0].unheard], [false, '', '', false]);
});

check('decisions: a hand-edited body keeps every line; context that looks like an option is escaped', () => {
  const s = splitDecision('Some context\n- a bullet\n1. **A** — first\nstray line\n2. **B**\nDecided: A');
  assert.deepEqual(s.options.map((o) => [o.label, o.description]), [['A', 'first'], ['B', '']]);
  assert.equal(s.context, 'Some context\n- a bullet\nstray line');
  assert.equal(s.answer, 'A');
  const body = joinDecision({ context: '1\\. **Not an option**\nDecided\\: not yet', options: DEC.options });
  assert.equal(splitDecision(body).options.length, 2);
  const p = withSection(parseTodoFile(''), 'decisions', [{ ...DEC, context: '1. **Sneaky** — x\nDecided: yes' }]);
  const [d] = listsOf(parseTodoFile(serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: undefined, updated: UPDATED }))).decisions;
  assert.equal(d.decided, false);
  assert.equal(d.answer, '');
  assert.equal(d.options.length, 2);
  assert.match(d.context, /Sneaky/);
});

check('heads-up: Got it and back; metadata in a title is stripped', () => {
  const p = withSection(parseTodoFile(''), 'notes', [{ title: 'Risky <!-- note id=zzz9 kind=risk -->', kind: 'nonsense' }]);
  const [n0] = listsOf(parseTodoFile(serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: undefined, updated: UPDATED }))).notes;
  assert.equal(n0.title, 'Risky note id=zzz9 kind=risk');
  assert.equal(n0.kind, 'limit');   // unknown kind falls back
  assert.equal(applyNoteSeen([n0], 'nope'), null);
  assert.equal(applyNoteSeen([n0], n0.id)[0].seen, true);
  assert.equal(applyNoteSeen([n0], n0.id, false)[0].seen, false);
});

check('v76 steps file with an unknown section still round-trips; old files gain no sections', () => {
  const text = '---\nsession: x\n---\n# Steps — t\n\n## Steps\n- [ ] A <!-- step id=aaa1 -->\n\n## Notes\nkeep me\n';
  const p = parseTodoFile(text);
  assert.deepEqual([p.decisions.length, p.notes.length], [0, 0]);
  const out = serialiseTodoFile({ id: ID, title: 't', parsed: p, claude: undefined, updated: UPDATED });
  assert.match(out, /## Notes\nkeep me/);
  assert.doesNotMatch(out, /## Decisions|## Heads-up/);
});

console.log(`\nall ${n} checks passed`);
