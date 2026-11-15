/*
 * Checks for Projects (v70): brief parsing, folder ownership, the first-message
 * header and part numbering. Pure functions only; nothing touches data/.
 * Run with `node tools/test-projects.js`. Exits non-zero on the first failure.
 */
import assert from 'node:assert/strict';

import {
  prettyName, readBrief, folderOwners, projectHeader, folderNameFor, checkFolderName, withH1, stubBrief,
  readStatus, withStatus,
} from '../lib/projects.js';
import {
  applyProjectPatch, isValidProjectId, substantiveText, lastLineOf, renumberParts, relinkChanges,
} from '../lib/sessions.js';

let n = 0;
function check(name, fn) { fn(); n += 1; console.log(`ok ${n} - ${name}`); }

check('name: brief H1, else the folder name without its domain prefix', () => {
  assert.equal(readBrief('---\nx: 1\n---\n# Garden Planner — Seasonal Notes\n\nbody').h1, 'Garden Planner — Seasonal Notes');
  assert.equal(readBrief('no heading here\n## Sub').h1, null);
  assert.equal(prettyName('04--garden-planner'), 'Garden planner');
  assert.equal(prettyName('03--reading-list-2026-2027'), 'Reading list 2026 2027');
  assert.equal(prettyName('Contractor Agreement Review'), 'Contractor Agreement Review');
});

check('code folders: ~ and /home forms agree, counted, trailing full stop dropped', () => {
  const { code } = readBrief('Code in ~/projects/garden-planner. Shots: /home/user/projects/garden-planner-shots and ~/projects/garden-planner/app.py,'
    + ' see `/home/user/projects/garden-planner`.');
  assert.deepEqual(code, [['~/projects/garden-planner', 3], ['~/projects/garden-planner-shots', 1]]);
});

const proj = (id, code, area = 'active') => ({ id, area, path: `${area === 'active' ? 'projects' : 'projects-archive'}/${id}`, code });

check('ownership: own project folder; code folder to the brief that names it most', () => {
  const owners = folderOwners([
    proj('01--photo-archive', [['~/projects/photo-archive', 3], ['~/projects/recipe-box', 1]]),
    proj('01--recipe-box-app', [['~/projects/recipe-box', 4]]),
  ]);
  assert.equal(owners['projects/01--photo-archive'], '01--photo-archive');
  assert.equal(owners['~/projects/recipe-box'], '01--recipe-box-app');
  assert.equal(owners['~/projects/photo-archive'], '01--photo-archive');
});

check('ownership: a tie is no owner; a learned mapping wins; archived projects own nothing', () => {
  const projects = [proj('a', [['~/projects/x', 2]]), proj('b', [['~/projects/x', 2]]), proj('old', [['~/projects/y', 5]], 'archive')];
  assert.equal(folderOwners(projects)['~/projects/x'], undefined);
  assert.equal(folderOwners(projects)['~/projects/y'], undefined);
  assert.equal(folderOwners(projects)['projects-archive/old'], undefined);
  assert.equal(folderOwners(projects, { '~/projects/x': 'b' })['~/projects/x'], 'b');
  assert.equal(folderOwners(projects, { '~/projects/x': 'gone' })['~/projects/x'], undefined);
});

check('header: name, folder, brief and code; brief and code optional', () => {
  assert.equal(projectHeader({ name: 'Garden Planner', path: 'projects/04--garden-planner', brief: 'projects/04--garden-planner/CLAUDE.md', codeFolders: ['~/projects/garden-planner'] }),
    'Project: Garden Planner (`projects/04--garden-planner/`). Brief: `projects/04--garden-planner/CLAUDE.md` — read it before starting. Code: `~/projects/garden-planner`.');
  assert.equal(projectHeader({ name: 'X', path: 'projects/X', brief: null, codeFolders: [] }), 'Project: X (`projects/X/`).');
});

check('project ids: folder names with spaces pass; paths and dot-names do not', () => {
  assert.ok(isValidProjectId('04--garden-planner'));
  assert.ok(isValidProjectId('Contractor Agreement Review'));
  for (const bad of ['', '../x', 'a/b', '.hidden', ' padded', 'a\\b', null, 7]) assert.ok(!isValidProjectId(bad), String(bad));
});

check('parts: joining numbers the next part; sides sit beside the latest; repeats keep the number', () => {
  const meta = {
    p1: { project: 'L', part: 1 }, p2: { project: 'L', part: 2 }, s1: { project: 'L', part: 2, side: true },
    other: { project: 'M', part: 7 },
  };
  const e = applyProjectPatch({}, { project: 'L', prevSession: 'p2' }, meta, 'new');
  assert.deepEqual(e, { project: 'L', part: 3, prevSession: 'p2' });
  meta.new = e;
  assert.deepEqual(applyProjectPatch({ ...e }, { project: 'L' }, meta, 'new'), e, 'same project again keeps part');
  assert.deepEqual(applyProjectPatch({}, { project: 'L', side: true }, meta, 'side2'), { project: 'L', part: 3, side: true });
  assert.deepEqual(applyProjectPatch({}, { project: 'Fresh', side: true }, meta, 'x'), { project: 'Fresh', part: 1, side: true });
});

check('parts: leaving clears all project fields; moving re-numbers; dismissal flag cleared on join', () => {
  const meta = { a: { project: 'L', part: 1 } };
  assert.deepEqual(applyProjectPatch({ project: 'L', part: 4, side: true, prevSession: 'a', name: 'n' }, { project: null }, meta, 'b'), { name: 'n' });
  assert.deepEqual(applyProjectPatch({ project: 'M', part: 9, prevSession: 'z', loose: true }, { project: 'L' }, meta, 'b'), { project: 'L', part: 2 });
});

check('prevSession: only valid ids, never itself, only inside a project', () => {
  assert.deepEqual(applyProjectPatch({}, { prevSession: 'abc' }, {}, 'me'), {});
  assert.deepEqual(applyProjectPatch({ project: 'L', part: 1 }, { prevSession: 'me' }, {}, 'me'), { project: 'L', part: 1 });
  assert.deepEqual(applyProjectPatch({ project: 'L', part: 1 }, { prevSession: '../x' }, {}, 'me'), { project: 'L', part: 1 });
});

check('titles ignore the project header line; a message that only mentions "Project:" keeps it', () => {
  const header = projectHeader({ name: 'Price Watch', path: 'projects/03--price-watch', brief: 'projects/03--price-watch/CLAUDE.md', codeFolders: ['~/projects/price-watch'] });
  assert.equal(substantiveText(`Fix the parser.\n\n${header}`), 'Fix the parser.');
  assert.equal(substantiveText(header), null);
  assert.equal(substantiveText('Project: what should it be called?'), 'Project: what should it be called?');
});

check('last line: the last assistant text, flattened to one plain line', () => {
  const a = (...texts) => texts.map((text, i) => ({ role: i % 2 ? 'user' : 'assistant', text }));
  assert.equal(lastLineOf(a('# Handover: Garden Planner\n\n## Goal\n- **Fix** the `parse_date` bug in [utils](u.py).')),
    'Handover: Garden Planner. Goal. Fix the parse_date bug in utils.');
  assert.equal(lastLineOf(a('| a | b |\n|---|:---:|\n| 1 | 2 |')), 'a b 1 2');
  assert.equal(lastLineOf(a('Earlier answer.', 'a question', '```\nonly code, never closed')), 'Earlier answer.');
  assert.equal(lastLineOf([{ role: 'user', text: 'no reply yet' }]), null);
  const long = lastLineOf(a('word '.repeat(80)));
  assert.equal(long.length, 160);
  assert.ok(long.endsWith('…'));
});

check('reorder: parts renumber 1..n in the given order; side chats follow their part', () => {
  const meta = {
    a: { project: 'L', part: 1 }, b: { project: 'L', part: 2 }, c: { project: 'L', part: 3 },
    sb: { project: 'L', part: 2, side: true }, x: { project: 'M', part: 1 },
  };
  assert.deepEqual(renumberParts(meta, 'L', ['c', 'a', 'b']), { c: 1, a: 2, b: 3, sb: 3 });
  assert.deepEqual(renumberParts(meta, 'L', ['a', 'b', 'c']), {}, 'same order changes nothing');
  assert.deepEqual(renumberParts({ a: { project: 'L', part: 1 }, c: { project: 'L', part: 5 } }, 'L', ['a', 'c']), { c: 2 }, 'gaps close');
  assert.deepEqual(renumberParts(meta, 'L', ['b', 'nope']), { b: 1, a: 2, sb: 1 }, 'unlisted parts keep their order after; unknown ids ignored');
});

check('part <-> side chat inside a project', () => {
  const meta = { a: { project: 'L', part: 1 }, b: { project: 'L', part: 2 } };
  assert.deepEqual(applyProjectPatch({ project: 'L', part: 2 }, { side: true }, meta, 'b'), { project: 'L', part: 1, side: true }, 'beside the part before');
  assert.deepEqual(applyProjectPatch({ project: 'L', part: 1 }, { side: true }, meta, 'a'), { project: 'L', part: 1, side: true }, 'Part 1 stays at 1');
  assert.deepEqual(applyProjectPatch({ project: 'L', part: 1, side: true }, { side: false }, meta, 's'), { project: 'L', part: 3 });
  assert.deepEqual(applyProjectPatch({}, { side: true }, meta, 'z'), {}, 'no project: ignored');
});

/* v92: managing projects. */

check('new folder: slug, or NN--slug with domains', () => {
  assert.equal(folderNameFor('Garden planner', '01', [['01', 'Personal'], ['02', 'Family']]), '01--garden-planner');
  assert.equal(folderNameFor('Garden planner', undefined, []), 'garden-planner');
  assert.throws(() => folderNameFor('Garden planner', '09', [['01', 'Personal'], ['02', 'Family']]), /Pick a domain/);
  const six = [['01', 'A'], ['03', 'C'], ['06', 'F']];
  assert.equal(folderNameFor('  Café & Bar — Plan!  ', '06', six), '06--cafe-bar-plan');
  assert.equal(folderNameFor('a/b/../c', '03', six), '03--a-b-c', 'separators and dots become dashes');
  assert.equal(folderNameFor('a/b/../c', undefined, []), 'a-b-c', 'no domains: the slug alone');
  assert.throws(() => folderNameFor('!!!', '01', six), /letters or numbers/);
  assert.throws(() => folderNameFor('x', '07', six), /domain/);
  assert.throws(() => folderNameFor('x', '../01', six), /domain/);
  assert.ok(folderNameFor('x'.repeat(300), '01', six).length <= 84);
});

check('rename: folder names are one safe segment', () => {
  assert.equal(checkFolderName(' 01--garden '), '01--garden');
  assert.equal(checkFolderName('Central Land Council Contractor Agreement'), 'Central Land Council Contractor Agreement');
  for (const bad of ['', '..', '.hidden', 'a/b', 'a\\b', 'a..b', 'x'.repeat(121)]) {
    assert.throws(() => checkFolderName(bad), /folder name/, bad);
  }
});

check('brief H1: replaced in place, else added after frontmatter', () => {
  assert.equal(withH1('# Old\n\nbody\n# Second', 'New'), '# New\n\nbody\n# Second');
  assert.equal(withH1('---\na: 1\n---\nbody', 'New'), '---\na: 1\n---\n# New\n\nbody');
  assert.equal(withH1('\n\nbody', 'New'), '# New\n\nbody');
  assert.equal(withH1('# Old', 'Cost $& more'), '# Cost $& more');
  assert.equal(readBrief(stubBrief('Garden planner', '01', '2026-10-05')).h1, 'Garden planner');
  assert.match(stubBrief('X', '01', '2026-10-05', [['01', 'Personal']]), /\*\*Domain:\*\* 01 Personal/);
  assert.doesNotMatch(stubBrief('X', 'Ce', '2026-10-05'), /Domain/, 'no domain line for an unprefixed folder');
});

check('relink: link keeps parts; steps pointers and other projects untouched', () => {
  const meta = {
    a: { project: 'old', part: 1 }, b: { project: 'old', part: 2, side: true, steps: 'project--old' },
    o: { project: 'other', part: 1 }, l: { name: 'loose', steps: 'project--old' },
  };
  assert.deepEqual(relinkChanges(meta, 'old', 'new'), {
    a: { project: 'new', part: 1 },
    b: { project: 'new', part: 2, side: true, steps: 'project--new' },
    l: { name: 'loose', steps: 'project--new' },
  });
  assert.deepEqual(meta.a, { project: 'old', part: 1 }, 'pure: input not changed');
});

check('relink: merge appends the chain after the target\'s newest part; one-offs follow', () => {
  const meta = {
    t1: { project: 'T', part: 1 }, t2: { project: 'T', part: 2 }, t3: { project: 'T', part: 3 }, ts: { project: 'T', part: 3, side: true },
    f1: { project: 'F', part: 1 }, f2: { project: 'F', part: 2 }, fs: { project: 'F', part: 1, side: true },
  };
  const out = relinkChanges(meta, 'F', 'T', { merge: true });
  assert.deepEqual(out, {
    f1: { project: 'T', part: 4 }, f2: { project: 'T', part: 5 }, fs: { project: 'T', part: 4, side: true },
  });
});

check('relink: rename re-points task files saved inside the moved folder only', () => {
  const meta = {
    a: { project: 'p', part: 1, todoFile: 'projects/p/tasks.md' },
    b: { todoFile: 'projects/p2/tasks.md' },
    c: { todoFile: '01-inbox/tasks.md' },
  };
  assert.deepEqual(relinkChanges(meta, 'p', 'q', { paths: { from: 'projects/p', to: 'projects/q' } }), {
    a: { project: 'q', part: 1, todoFile: 'projects/q/tasks.md' },
  });
});

check('status: a state at the start of the Status line, then the note', () => {
  assert.equal(readStatus('# T\n\nbody'), null);
  assert.deepEqual(readStatus('**Status:** On hold — waiting on a quote'), { state: 'on-hold', note: 'waiting on a quote' });
  assert.deepEqual(readStatus('**Status:** on track'), { state: 'on-track', note: '' });
  assert.deepEqual(readStatus('**Status:** At risk - budget'), { state: 'at-risk', note: 'budget' });
  assert.deepEqual(readStatus('**Status:** Off track: blocked'), { state: 'off-track', note: 'blocked' });
  assert.deepEqual(readStatus('**Status:** Complete.'), { state: 'complete', note: '.' });
  assert.deepEqual(readStatus('**Status:** On hold since 2026-10-06 — a quote'), { state: 'on-hold', note: 'since 2026-10-06 — a quote' });
  assert.deepEqual(readStatus('**Status:** Phase 1 MVP in progress'), { state: null, note: 'Phase 1 MVP in progress' });
  assert.deepEqual(readStatus('**Status:** Completed in May'), { state: null, note: 'Completed in May' });
  assert.deepEqual(readBrief('# T\n**Status:** Complete').status, { state: 'complete', note: '' });
});

check('status: write replaces the line and changes nothing else', () => {
  const brief = '# T\n\nOne-liner.\n\n**Domain:** 01 Personal\n**Status:** Shipped long ago.\n**Started:** 2026-08-23\n\n## Goal\n\n**Status:** not this one\n';
  assert.equal(withStatus(brief, { state: 'on-hold', note: 'waiting\non a quote' }),
    brief.replace('**Status:** Shipped long ago.', '**Status:** On hold — waiting on a quote'));
  assert.equal(withStatus(brief, { state: null }), brief.replace('**Status:** Shipped long ago.\n', ''));
  assert.equal(withStatus(brief, { state: 'complete', note: 'cost $& and $1' }),
    brief.replace('**Status:** Shipped long ago.', () => '**Status:** Complete — cost $& and $1'));
  assert.throws(() => withStatus(brief, { state: 'blocked' }), /Not a status/);
});

check('status: inserted after the key block, else after the H1, else after frontmatter', () => {
  assert.equal(withStatus('# T\n\nOne-liner.\n\n**Domain:** 01\n**Started:** x\n\n## Goal\n', { state: 'at-risk' }),
    '# T\n\nOne-liner.\n\n**Domain:** 01\n**Started:** x\n**Status:** At risk\n\n## Goal\n');
  assert.equal(withStatus('# T\n\nBody text.\n\n## Goal\n\n**Why:** later\n', { state: 'on-track' }),
    '# T\n\n**Status:** On track\n\nBody text.\n\n## Goal\n\n**Why:** later\n');
  assert.equal(withStatus('---\ntags: x\n---\nJust text.\n', { state: 'complete' }),
    '---\ntags: x\n---\n**Status:** Complete\n\nJust text.\n');
  assert.equal(withStatus('Just text.\n', { state: 'complete' }), '**Status:** Complete\n\nJust text.\n');
  assert.equal(withStatus('# T\n', { state: null }), '# T\n');
  const stub = stubBrief('Garden planner', '01', '2026-10-06', [['01', 'Personal'], ['02', 'Family']]);
  assert.deepEqual(readStatus(withStatus(stub, { state: 'on-hold', note: 'n' })), { state: 'on-hold', note: 'n' });
  assert.match(withStatus(stub, { state: 'on-hold' }), /\*\*Started:\*\* 2026-10-06\n\*\*Status:\*\* On hold\n\nBrief/);
});

check('status: header carries a set state, not a free-text one', () => {
  const base = { name: 'P', path: 'projects/p', brief: 'projects/p/CLAUDE.md', codeFolders: [] };
  assert.match(projectHeader({ ...base, status: { state: 'on-hold', note: 'a quote' } }), /Status: On hold — a quote\.$/);
  assert.doesNotMatch(projectHeader({ ...base, status: { state: null, note: 'x' } }), /Status/);
  assert.doesNotMatch(projectHeader(base), /Status/);
});

console.log(`\nall ${n} checks passed`);
