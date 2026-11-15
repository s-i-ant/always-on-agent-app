/**
 * Composer autocomplete for `/` commands and `@` file references, modelled on
 * the Claude Code terminal UI.
 *
 * `/` only triggers at the very start of the input, matching the terminal:
 * a slash mid-sentence is just a slash. `@` triggers anywhere a word can begin.
 *
 * Command names come from a static catalogue in `commands.js` so the menu works
 * on a cold install, merged with anything discovered from a run's `system/init`
 * event so personal and project skills appear too.
 */

import { allCommands } from './commands.js';

const MAX_ITEMS = 40;

// v79: line icons in place of emoji, drawn in the app's accent.
// Shared with app.js (v93): Files and the project dialogs use the same folder and file icons.
export const ICONS = {
  slash: '<svg viewBox="0 0 24 24"><path d="M15 4 9 20"/></svg>',
  dir: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  here: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="m9 13 2 2 4-4"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/></svg>',
};

export function initAutocomplete({ input, api, loadSlashCommands, onChange }) {
  const box = document.getElementById('ac');
  if (!box || !input) return { isActive: () => false };

  let items = [];
  let index = 0;
  let token = null;
  let seq = 0;
  let heading = '';

  const close = () => {
    box.hidden = true;
    box.innerHTML = '';
    items = [];
    token = null;
  };

  const render = () => {
    if (!items.length) { close(); return; }
    box.innerHTML = `<div class="ac-head">${escape(heading)}</div><div class="ac-list">${items
      .map((it, i) => `<button class="ac-item${i === index ? ' on' : ''}" type="button" data-i="${i}">
        <span class="ac-ico" aria-hidden="true">${ICONS[it.icon] ?? ''}</span>
        <span class="ac-label">${escape(it.label)}</span>
        ${it.hint ? `<span class="ac-hint">${escape(it.hint)}</span>` : ''}
      </button>`)
      .join('')}</div><div class="ac-foot">↑↓ move · Enter or Tab pick · Esc close</div>`;
    box.hidden = false;
    // Keep the highlighted row in view as the arrow keys move it.
    const list = box.querySelector('.ac-list');
    const on = list.querySelector('.ac-item.on');
    list.scrollTop = on ? Math.max(0, on.offsetTop + on.offsetHeight - list.clientHeight) : 0;
  };

  const escape = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  /** What, if anything, is being typed at the caret. */
  function tokenAt(value, caret) {
    const before = value.slice(0, caret);
    const slash = before.match(/^\/([\w:-]*)$/);
    if (slash) return { kind: 'slash', query: slash[1], start: 0, end: caret };
    const at = before.match(/(?:^|\s)@(\S*)$/);
    if (at) return { kind: 'at', query: at[1], start: caret - at[1].length - 1, end: caret };
    return null;
  }

  function slashItems(query) {
    const q = query.toLowerCase();
    return allCommands(loadSlashCommands())
      .filter((c) => c.name.toLowerCase().includes(q))
      .sort((a, b) => {
        const ap = a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bp = b.name.toLowerCase().startsWith(q) ? 0 : 1;
        // Documented commands first, then alphabetical.
        return ap - bp || (b.known ? 1 : 0) - (a.known ? 1 : 0) || a.name.localeCompare(b.name);
      })
      .slice(0, MAX_ITEMS)
      .map((c) => ({ icon: 'slash', label: c.name, hint: c.desc, insert: `/${c.name} `, isDir: false }));
  }

  async function atItems(query) {
    const cut = query.lastIndexOf('/');
    const dir = cut >= 0 ? query.slice(0, cut) : '';
    const prefix = (cut >= 0 ? query.slice(cut + 1) : query).toLowerCase();

    let listing;
    try {
      listing = await api(`/api/files?dir=${encodeURIComponent(dir)}`);
    } catch {
      return [];
    }

    /*
     * Referencing the folder itself, not something in it.
     *
     * Tapping a folder row navigates into it, which is what a file picker
     * should do — so there was no way to select the folder. This entry appears
     * once you are inside one and have not started typing a name, which is
     * exactly when "I meant the folder" is the live question. A secondary tap
     * target on each row would be the alternative, and a poor one on a phone.
     */
    const useFolder = dir && !prefix
      ? [{
        icon: 'here',
        label: 'Use this folder',
        hint: dir,
        insert: `@${dir} `,
        isDir: false,   // false so the menu closes rather than re-listing
      }]
      : [];

    return useFolder.concat(listing.entries
      .filter((e) => e.name.toLowerCase().includes(prefix))
      .sort((a, b) => {
        const ap = a.name.toLowerCase().startsWith(prefix) ? 0 : 1;
        const bp = b.name.toLowerCase().startsWith(prefix) ? 0 : 1;
        return ap - bp || (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1);
      })
      .slice(0, MAX_ITEMS)
      .map((e) => ({
        icon: e.isDir ? 'dir' : 'file',
        label: e.name,
        hint: e.isDir ? '' : formatSize(e.size),
        // A directory keeps the menu open so the path can be walked down.
        insert: e.isDir ? `@${e.path}/` : `@${e.path} `,
        isDir: e.isDir,
      })));
  }

  function formatSize(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function update() {
    const t = tokenAt(input.value, input.selectionStart ?? input.value.length);
    if (!t) { close(); return; }
    token = t;
    index = 0;
    const dir = t.kind === 'at' && t.query.includes('/') ? t.query.slice(0, t.query.lastIndexOf('/')) : '';
    heading = t.kind === 'slash' ? 'Commands' : dir ? `Files · ${dir}/` : 'Files · workspace';

    const mine = ++seq;
    const next = t.kind === 'slash' ? slashItems(t.query) : await atItems(t.query);
    if (mine !== seq) return;   // a newer keystroke already superseded this
    items = next;
    render();
  }

  function choose(i) {
    const it = items[i];
    if (!it || !token) return;
    const value = input.value;
    input.value = value.slice(0, token.start) + it.insert + value.slice(token.end);
    const caret = token.start + it.insert.length;
    input.setSelectionRange(caret, caret);
    input.focus();
    onChange?.();
    if (it.isDir) update();   // walking into a folder: keep suggesting
    else close();
  }

  input.addEventListener('input', update);
  input.addEventListener('click', update);

  /*
   * Capture phase, so this runs before the composer's Enter-to-send listener
   * whatever order the two were registered in. Bubble phase left it second:
   * Enter with the menu open sent the half-typed "@ac" and only then tried to
   * pick the suggestion. The composer skips any Enter this handler claimed
   * (`defaultPrevented`).
   *
   * `token` is set from the moment a lookup starts, before the file listing
   * returns, so an Enter landing in that gap is held rather than sending.
   */
  input.addEventListener('keydown', (e) => {
    if (!token) return;
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && (box.hidden || !items.length)) {
      e.preventDefault();   // lookup still in flight — wait for the menu
      return;
    }
    if (box.hidden || !items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      index = (index + 1) % items.length;
      render();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      index = (index - 1 + items.length) % items.length;
      render();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      choose(index);
    } else if (e.key === 'Escape') {
      close();
    }
  }, true);

  // pointerdown, not click: click fires after blur, which would close the menu
  // and drop the selection on touch.
  box.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest('.ac-item');
    if (!btn) return;
    e.preventDefault();
    choose(Number(btn.dataset.i));
  });

  input.addEventListener('blur', () => setTimeout(close, 120));

  /*
   * True while a suggestion menu is open or its lookup is in flight. The
   * composer checks this before sending on Enter, so the fix does not rest on
   * listener order alone (capture-before-bubble at the target is newer DOM
   * behaviour).
   */
  return { isActive: () => token !== null };
}
