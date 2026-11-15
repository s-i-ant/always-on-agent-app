/**
 * The composer: an Obsidian-style live-preview markdown editor (v78), on
 * CodeMirror 6 (vendored as one file, ./vendor/cm6.js — build notes in
 * vendor/codemirror/).
 *
 * What it is:
 *  - You type markdown; it is styled in place. Markers (`**`, `#`, `>`, `==`,
 *    `[[`…) fade in on the line the caret is on and hide everywhere else.
 *  - No toolbar. The stored value is always the exact markdown typed: what
 *    goes to Claude, drafts and Steps is byte-for-byte what you wrote.
 *
 * How it plugs in: createComposer() swaps the <textarea> for the editor and
 * returns a facade with the slice of the textarea API the app and complete.js
 * use (value, selectionStart/End, setSelectionRange, focus, addEventListener).
 * Setting `value` does not fire `input`, exactly like a textarea.
 *
 * Syntax shared with the chat renderer comes from mdsyntax.js.
 */
import {
  EditorState, EditorSelection, Annotation, Prec, EditorView, keymap, placeholder, Decoration, ViewPlugin,
  WidgetType, history, historyKeymap, defaultKeymap, insertNewline, Language, defineLanguageFacet, syntaxTree,
  markdownParser, GFM,
} from './vendor/cm6.js';
import { CALLOUT_RE, calloutFamily, calloutTitle } from './mdsyntax.js';

/* ---------------- parser: GFM plus Obsidian's ==highlight== and [[wikilinks]] ---------------- */

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~¡-¿‐-‧]/;
const HighlightDelim = { resolve: 'Highlight', mark: 'HighlightMark' };

const Highlight = {
  defineNodes: [{ name: 'Highlight' }, { name: 'HighlightMark' }],
  parseInline: [{
    name: 'Highlight',
    // Same flanking rules as ~~strike~~ in @lezer/markdown, so `a == b` stays text.
    parse(cx, next, pos) {
      if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
      const before = cx.slice(pos - 1, pos);
      const after = cx.slice(pos + 2, pos + 3);
      const sBefore = /\s|^$/.test(before);
      const sAfter = /\s|^$/.test(after);
      const pBefore = PUNCT.test(before);
      const pAfter = PUNCT.test(after);
      return cx.addDelimiter(HighlightDelim, pos, pos + 2,
        !sAfter && (!pAfter || sBefore || pBefore),
        !sBefore && (!pBefore || sAfter || pAfter));
    },
    after: 'Emphasis',
  }],
};

const WIKI_AT = /^\[\[([^[\]|\n]+)(\|[^[\]\n]+)?\]\]/;

const WikiLink = {
  defineNodes: [{ name: 'WikiLink' }, { name: 'WikiMark' }, { name: 'WikiTarget' }],
  parseInline: [{
    name: 'WikiLink',
    parse(cx, next, pos) {
      if (next !== 91 || cx.char(pos + 1) !== 91) return -1;
      const m = WIKI_AT.exec(cx.slice(pos, cx.end));
      if (!m) return -1;
      const end = pos + m[0].length;
      const kids = [cx.elt('WikiMark', pos, pos + 2)];
      // With an alias, `target|` is markup too: only the alias shows.
      if (m[2]) kids.push(cx.elt('WikiTarget', pos + 2, pos + 3 + m[1].length));
      kids.push(cx.elt('WikiMark', end - 2, end));
      return cx.addElement(cx.elt('WikiLink', pos, end, kids));
    },
    before: 'Link',
  }],
};

const mdLanguage = new Language(
  defineLanguageFacet({ commentTokens: { block: { open: '<!--', close: '-->' } } }),
  markdownParser.configure([GFM, Highlight, WikiLink]),
  [],
  'markdown',
);

/* ---------------- live preview ---------------- */

class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-bullet';
    s.textContent = '•';
    return s;
  }
}

class TaskWidget extends WidgetType {
  constructor(done, pos) { super(); this.done = done; this.pos = pos; }
  eq(o) { return o.done === this.done && o.pos === this.pos; }
  toDOM(view) {
    const box = document.createElement('span');
    box.className = `cm-md-task${this.done ? ' on' : ''}`;
    box.setAttribute('aria-hidden', 'true');
    // Tick by tapping the box: rewrite the one character between the brackets.
    box.addEventListener('mousedown', (e) => {
      e.preventDefault();
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.done ? ' ' : 'x' } });
    });
    return box;
  }
  ignoreEvent() { return false; }
}

class LabelWidget extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(o) { return o.text === this.text; }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-callout-label';
    s.textContent = this.text;
    return s;
  }
}

const hide = Decoration.replace({});
const markCls = (cls) => Decoration.mark({ class: cls });
const lineCls = (cls) => Decoration.line({ class: cls });

const INLINE_STYLE = {
  StrongEmphasis: 'cm-md-strong',
  Emphasis: 'cm-md-em',
  Strikethrough: 'cm-md-strike',
  InlineCode: 'cm-md-code',
  Highlight: 'cm-md-hl',
  WikiLink: 'cm-md-wiki',
  Link: 'cm-md-link',
  URL: 'cm-md-url',
};
const INLINE_MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'HighlightMark', 'WikiMark', 'WikiTarget']);

/** Line numbers the caret or selection touches — only while the editor has focus. */
function activeLines(view) {
  const lines = new Set();
  if (!view.hasFocus) return lines;
  const { doc } = view.state;
  for (const r of view.state.selection.ranges) {
    for (let n = doc.lineAt(r.from).number; n <= doc.lineAt(r.to).number; n++) lines.add(n);
  }
  return lines;
}

function buildDecorations(view) {
  const { state } = view;
  const { doc } = state;
  const active = activeLines(view);
  const isActive = (pos) => active.has(doc.lineAt(pos).number);
  const decos = [];
  // Hide a marker plus the space after it (`# `, `> `), or dim it on the caret's line.
  const marker = (from, to, withSpace = false) => {
    const end = withSpace && doc.sliceString(to, to + 1) === ' ' ? to + 1 : to;
    if (from >= end) return;
    decos.push((isActive(from) ? markCls('cm-md-mark') : hide).range(from, end));
  };
  const eachLine = (from, to, fn) => {
    for (let pos = from; pos <= to;) {
      const line = doc.lineAt(pos);
      fn(line);
      pos = line.to + 1;
    }
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const h = /^ATXHeading(\d)$/.exec(name);
        if (h) {
          decos.push(lineCls(`cm-md-h cm-md-h${h[1]}`).range(doc.lineAt(node.from).from));
          return;
        }
        if (name === 'HeaderMark') {
          // Setext underlines are left alone; only ATX `#` markers hide.
          if (node.node.parent?.name.startsWith('ATXHeading')) marker(node.from, node.to, true);
          return;
        }
        if (INLINE_STYLE[name]) {
          if (node.to > node.from) decos.push(markCls(INLINE_STYLE[name]).range(node.from, node.to));
          if (name === 'Link') {
            // [label](url): off the caret's line only the label shows.
            const kids = node.node.getChildren('LinkMark');
            const url = node.node.getChild('URL');
            if (kids.length >= 2 && !isActive(node.from)) {
              marker(kids[0].from, kids[0].to);
              marker(kids[1].from, node.to);
              return false;
            }
            if (url) decos.push(markCls('cm-md-mark').range(url.from, url.to));
          }
          return;
        }
        if (INLINE_MARKS.has(name)) { marker(node.from, node.to); return; }
        if (name === 'CodeMark' && node.node.parent?.name === 'InlineCode') { marker(node.from, node.to); return; }
        if (name === 'FencedCode') {
          eachLine(node.from, node.to, (line) => decos.push(lineCls('cm-md-codeblock').range(line.from)));
          const first = doc.lineAt(node.from);
          const last = doc.lineAt(node.to);
          decos.push(lineCls('cm-md-fence').range(first.from));
          if (last.number !== first.number && /^\s*(`{3,}|~{3,})\s*$/.test(last.text)) decos.push(lineCls('cm-md-fence').range(last.from));
          return false;
        }
        if (name === 'Blockquote') {
          const first = doc.lineAt(node.from);
          const body = first.text.replace(/^\s*>\s?/, '');
          const callout = CALLOUT_RE.exec(body);
          const cls = callout ? `cm-md-callout cm-md-callout-${calloutFamily(callout[1])}` : 'cm-md-quote';
          // v87: only lines that start with `>`. The parser also takes in a
          // "lazy" line typed straight after a quote, which the chat renders
          // outside it, so the quote looked impossible to leave.
          let lastQuoted = first;
          eachLine(node.from, node.to, (line) => {
            if (!/^\s*>/.test(line.text)) return;
            decos.push(lineCls(cls).range(line.from));
            lastQuoted = line;
          });
          if (callout) {
            // v79: first and last lines close the box's top and bottom edges.
            decos.push(lineCls('cm-md-callout-first').range(first.from));
            decos.push(lineCls('cm-md-callout-last').range(lastQuoted.from));
            decos.push(lineCls('cm-md-callout-title').range(first.from));
            const start = first.from + first.text.indexOf('[!');
            const end = start + callout[0].length - callout[3].length;
            if (isActive(start)) decos.push(markCls('cm-md-mark').range(start, end));
            else if (callout[3].trim()) decos.push(hide.range(start, end));
            else decos.push(Decoration.replace({ widget: new LabelWidget(calloutTitle(callout[1])) }).range(start, end));
          }
          return;
        }
        if (name === 'QuoteMark') { marker(node.from, node.to, true); return; }
        if (name === 'ListMark') {
          const item = node.node.parent;
          const task = item?.getChild('Task')?.getChild('TaskMarker');
          const bullet = /^[-*+]$/.test(doc.sliceString(node.from, node.to));
          if (isActive(node.from)) {
            decos.push(markCls('cm-md-listmark').range(node.from, node.to));
          } else if (task) {
            // `- [ ] ` becomes a tappable box.
            const done = /x/i.test(doc.sliceString(task.from, task.to));
            const end = doc.sliceString(task.to, task.to + 1) === ' ' ? task.to + 1 : task.to;
            decos.push(Decoration.replace({ widget: new TaskWidget(done, task.from) }).range(node.from, end));
            if (done) {
              const line = doc.lineAt(node.from);
              if (end < line.to) decos.push(markCls('cm-md-done').range(end, line.to));
            }
          } else if (bullet) {
            decos.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
          } else {
            decos.push(markCls('cm-md-listmark').range(node.from, node.to));
          }
          return;
        }
        if (name === 'TaskMarker' && isActive(node.from)) {
          decos.push(markCls('cm-md-mark').range(node.from, node.to));
          return;
        }
        if (name === 'HorizontalRule') {
          decos.push(lineCls('cm-md-hr').range(doc.lineAt(node.from).from));
        }
      },
    });
  }
  return Decoration.set(decos, true);
}

const livePreview = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = buildDecorations(view); }
  update(u) {
    if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged
      || syntaxTree(u.startState) !== syntaxTree(u.state)) {
      this.decorations = buildDecorations(u.view);
    }
  }
}, { decorations: (v) => v.decorations });

/* ---------------- structure keys (v87): Tab in lists and code, leaving a block ---------------- */

const LIST_ITEM = /^(\s*)([-*+]|(\d+)([.)]))(\s+)/;
const CODE_INDENT = '    ';

/** The fenced code block around `pos`, or null. */
function fenceAt(state, pos) {
  for (let n = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === 'FencedCode') return n;
  }
  return null;
}

/** A list item line: its indent, marker, number, and where its text starts. */
function listItem(text) {
  const m = LIST_ITEM.exec(text);
  if (!m) return null;
  return {
    indent: m[1].length,
    marker: m[2],
    num: m[3] ? Number(m[3]) : null,
    delim: m[4] ?? '',
    width: m[2].length + m[5].length,   // marker plus its spaces: where a child must start
    len: m[1].length + m[2].length,     // indent plus marker: the span Tab rewrites
  };
}

/** The nearest list item above line `n` whose indent passes `test`; null once the list ends. */
function itemAbove(doc, n, test) {
  for (let k = n - 1; k >= 1; k--) {
    const text = doc.line(k).text;
    if (!text.trim()) continue;
    const it = listItem(text);
    if (it && test(it.indent)) return it;
    if (!it && !/^\s/.test(text)) return null;   // an unindented paragraph ends the list
  }
  return null;
}

/**
 * Tab / Shift+Tab on list items, Obsidian-style: nest under the item above
 * (to its text column, so `1.` children sit under the text, not the number) or
 * step out to the parent's level. Children move with their item; a moved
 * numbered item renumbers to fit its new list. Returns true if the selection
 * touched a list item at all.
 */
function indentList(view, dir) {
  const { state } = view;
  const { doc } = state;
  const nums = new Set();
  for (const r of state.selection.ranges) {
    for (let k = doc.lineAt(r.from).number; k <= doc.lineAt(r.to).number; k++) nums.add(k);
  }
  const changes = [];
  let found = false;
  let done = 0;
  for (const n of [...nums].sort((a, b) => a - b)) {
    if (n <= done) continue;
    const line = doc.line(n);
    const it = listItem(line.text);
    if (!it || fenceAt(state, line.from)) continue;
    found = true;
    let to;
    let { num } = it;
    if (dir > 0) {
      const sib = itemAbove(doc, n, (i) => i <= it.indent);
      if (!sib || sib.indent < it.indent) continue;   // first at its level: nothing to nest under
      to = sib.indent + sib.width;
      if (num !== null) {
        const prev = itemAbove(doc, n, (i) => i <= to);
        num = prev && prev.indent === to && prev.num !== null ? prev.num + 1 : 1;
      }
    } else {
      if (!it.indent) continue;
      const parent = itemAbove(doc, n, (i) => i < it.indent);
      to = parent ? parent.indent : 0;
      if (num !== null && parent?.num != null) num = parent.num + 1;
    }
    const delta = to - it.indent;
    changes.push({ from: line.from, to: line.from + it.len, insert: ' '.repeat(to) + (num === null ? it.marker : `${num}${it.delim}`) });
    let k = n + 1;
    for (; k <= doc.lines; k++) {
      const sub = doc.line(k);
      if (!sub.text.trim()) continue;
      const lead = /^\s*/.exec(sub.text)[0].length;
      if (lead <= it.indent) break;
      changes.push(delta > 0 ? { from: sub.from, insert: ' '.repeat(delta) } : { from: sub.from, to: sub.from + Math.min(-delta, lead) });
    }
    done = k - 1;
  }
  if (changes.length) view.dispatch({ changes, userEvent: 'input.indent', scrollIntoView: true });
  return found;
}

/** Tab inside a code block: four spaces at the caret, or (de)indent the selected lines. */
function indentCode(view, dir) {
  const { state } = view;
  const { doc } = state;
  if (dir > 0 && state.selection.ranges.every((r) => r.empty)) {
    view.dispatch(state.replaceSelection(CODE_INDENT), { userEvent: 'input', scrollIntoView: true });
    return;
  }
  const changes = [];
  const seen = new Set();
  for (const r of state.selection.ranges) {
    for (let k = doc.lineAt(r.from).number; k <= doc.lineAt(r.to).number; k++) {
      if (seen.has(k)) continue;
      seen.add(k);
      const line = doc.line(k);
      if (dir > 0) { changes.push({ from: line.from, insert: CODE_INDENT }); continue; }
      const lead = /^(\t| {1,4})/.exec(line.text);
      if (lead) changes.push({ from: line.from, to: line.from + lead[0].length });
    }
  }
  if (changes.length) view.dispatch({ changes, userEvent: 'input.indent' });
}

/*
 * The browser's Tab moves focus out of the box (the reported bug). In the
 * composer Tab always stays: list items nest, code indents, anything else is
 * left alone. Shift+Tab reverses.
 */
function tabKey(view, dir) {
  if (indentList(view, dir)) return true;
  if (fenceAt(view.state, view.state.selection.main.head)) indentCode(view, dir);
  return true;
}

/** Enter at the end of an opening ``` with no closing fence: put the closing fence in. */
function closeFence(view) {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const line = state.doc.lineAt(sel.head);
  const m = /^(\s*)(`{3,}|~{3,})[^`]*$/.exec(line.text);
  if (!m || sel.head !== line.to) return false;
  const fence = fenceAt(state, line.to);
  if (!fence || state.doc.lineAt(fence.from).number !== line.number || fence.getChildren('CodeMark').length > 1) return false;
  view.dispatch({
    changes: { from: line.to, insert: `\n${m[1]}\n${m[1]}${m[2]}` },
    selection: EditorSelection.cursor(line.to + 1 + m[1].length),
    userEvent: 'input',
    scrollIntoView: true,
  });
  return true;
}

/** The code block or quote the text ends in, if any: there is no line after it to put the caret on. */
function blockAtEnd(state) {
  const { doc } = state;
  const last = doc.line(doc.lines);
  const fence = fenceAt(state, doc.length);
  if (fence) return { fence, last };
  if (/^\s*>/.test(last.text)) return { last };
  return null;
}

/*
 * Make a line after a trailing code block or quote and put the caret on it.
 * An unclosed fence gets its closing fence first; otherwise the new line
 * would still be code.
 */
function leaveBlock(view) {
  const end = blockAtEnd(view.state);
  if (!end) return false;
  const { doc } = view.state;
  let insert = '\n';
  if (end.fence && end.fence.getChildren('CodeMark').length < 2) {
    const open = /^\s*(`{3,}|~{3,})/.exec(doc.sliceString(end.fence.from, end.fence.to))?.[1] ?? '```';
    insert = `${end.last.text.trim() ? '\n' : ''}${open}\n`;
  }
  view.dispatch({
    changes: { from: doc.length, insert },
    selection: EditorSelection.cursor(doc.length + insert.length),
    userEvent: 'input',
    scrollIntoView: true,
  });
  return true;
}

/* ---------------- the textarea-shaped facade ---------------- */

const Programmatic = Annotation.define();

/**
 * Replace the textarea with the editor. `onEnter(shift)` decides what Enter
 * does (send, continue a list) and returns true when it handled it; otherwise
 * a plain newline goes in.
 */
export function createComposer(textarea, { onEnter }) {
  const inputListeners = new Set();
  let facade = null;

  const view = new EditorView({
    state: EditorState.create({
      doc: textarea.value,
      extensions: [
        // Highest: a keydown something else already claimed (the @ / slash
        // menu, in capture phase) must not also reach Enter-to-send.
        Prec.highest(EditorView.domEventHandlers({
          keydown: (e) => e.defaultPrevented,
          // v87: a click below a trailing code block or quote starts a line after it.
          mousedown: (e, v) => {
            if (e.button !== 0 || !blockAtEnd(v.state)) return false;
            const end = v.coordsAtPos(v.state.doc.length);
            if (!end || e.clientY <= end.bottom) return false;
            e.preventDefault();
            v.focus();
            return leaveBlock(v);
          },
        })),
        Prec.highest(keymap.of([
          { key: 'Enter', run: (v) => onEnter(false) || closeFence(v) || insertNewline(v) },
          { key: 'Tab', run: (v) => tabKey(v, 1) },
          { key: 'Shift-Tab', run: (v) => tabKey(v, -1) },
          // Down from the end of a trailing code block or quote: out of it.
          {
            key: 'ArrowDown',
            run: (v) => {
              const s = v.state.selection.main;
              return s.empty && v.moveVertically(s, true).head === s.head && leaveBlock(v);
            },
          },
          { key: 'Shift-Enter', run: (v) => onEnter(true) || insertNewline(v) },
          { key: 'Mod-Enter', run: () => onEnter(false, true) },
        ])),
        history(),
        keymap.of([...historyKeymap, ...defaultKeymap.filter((b) => b.key !== 'Enter' && b.key !== 'Mod-Enter')]),
        mdLanguage,
        livePreview,
        EditorView.lineWrapping,
        placeholder(textarea.getAttribute('placeholder') ?? ''),
        // Through CodeMirror, not classList: it rewrites the root's class attribute.
        EditorView.editorAttributes.of({ class: 'composer-editor' }),
        // v87: room under a trailing code block or quote to click into.
        EditorView.editorAttributes.of((v) => (blockAtEnd(v.state) ? { class: 'cm-md-tail' } : null)),
        EditorView.contentAttributes.of({
          autocapitalize: textarea.getAttribute('autocapitalize') ?? 'sentences',
          autocorrect: textarea.getAttribute('autocorrect') ?? 'on',
          spellcheck: 'true',
          enterkeyhint: textarea.getAttribute('enterkeyhint') ?? 'enter',
          'aria-label': 'Message Claude',
          'aria-multiline': 'true',
        }),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged || u.transactions.some((tr) => tr.annotation(Programmatic))) return;
          const ev = new Event('input');
          for (const fn of inputListeners) fn.call(facade, ev);
        }),
      ],
    }),
  });
  view.dom.id = textarea.id;
  textarea.replaceWith(view.dom);

  const clamp = (n) => Math.max(0, Math.min(Number(n) || 0, view.state.doc.length));

  /*
   * Setting the value changes only the span that differs, so a list
   * continuation or an autocomplete pick is a small edit (and one undo step),
   * not a wholesale replace. The caret goes to the end, as a textarea's does;
   * callers that care set it afterwards.
   */
  function setValue(next) {
    const cur = view.state.doc.toString();
    next = String(next ?? '');
    if (cur === next) return;
    let a = 0;
    while (a < cur.length && a < next.length && cur[a] === next[a]) a++;
    let b = 0;
    while (b < cur.length - a && b < next.length - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++;
    view.dispatch({
      changes: { from: a, to: cur.length - b, insert: next.slice(a, next.length - b) },
      selection: EditorSelection.cursor(next.length),
      annotations: Programmatic.of(true),
    });
  }

  facade = {
    isEditor: true,
    view,
    get value() { return view.state.doc.toString(); },
    set value(v) { setValue(v); },
    get selectionStart() { return view.state.selection.main.from; },
    get selectionEnd() { return view.state.selection.main.to; },
    setSelectionRange(a, b = a) {
      view.dispatch({ selection: EditorSelection.range(clamp(a), clamp(b)), annotations: Programmatic.of(true) });
    },
    focus() { view.focus(); },
    blur() { view.contentDOM.blur(); },
    get hasFocus() { return view.hasFocus; },
    // v87: for continueList() — no list carry-on inside code; an empty nested item steps out.
    inCode() { return Boolean(fenceAt(view.state, view.state.selection.main.head)); },
    indentList(dir) { return indentList(view, dir); },
    addEventListener(type, fn, opts) {
      if (type === 'input') inputListeners.add(fn);
      else view.contentDOM.addEventListener(type, fn, opts);
    },
    removeEventListener(type, fn, opts) {
      if (type === 'input') inputListeners.delete(fn);
      else view.contentDOM.removeEventListener(type, fn, opts);
    },
    // The editor sizes itself (max-height in CSS); autoGrow's writes are no-ops.
    style: {},
    get scrollHeight() { return view.dom.scrollHeight; },
  };
  return facade;
}
