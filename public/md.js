/**
 * Minimal markdown renderer.
 *
 * Written rather than vendored to keep the zero-dependency posture.
 *
 * Security: this renders model output into innerHTML, so everything is HTML-
 * escaped BEFORE any markup is introduced, and link hrefs are scheme-checked.
 * Never reorder those steps. Alignment and state are emitted as classes, never
 * as a style attribute, so the output stays inside a tight tag/attribute
 * allowlist that `tools/audit-md.js` enforces.
 */

import { HIGHLIGHT_RE, WIKILINK_RE, CALLOUT_RE, wikiLabel, calloutFamily, calloutTitle } from './mdsyntax.js';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function safeUrl(url) {
  const trimmed = url.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return trimmed;
  return null;
}

// Operates on already-escaped text.
function inline(text) {
  let out = text;

  // Inline code first — its contents must not be touched by later rules.
  // A span opens and closes on backtick runs of the same length, so
  // ```` ```text ```` is inline code containing a fence marker (CommonMark).
  const spans = [];
  out = out.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, ticks, code) => {
    // One space each side is padding, there so the content can start or end
    // with a backtick.
    if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
    spans.push(code);
    return `IC${spans.length - 1}`;
  });

  // v78: Obsidian [[wikilinks]] show their alias or target. Styled, not
  // followed — there is no workspace page to open from a chat bubble yet.
  out = out.replace(WIKILINK_RE, (_, target, alias) => `<span class="md-wiki">${wikiLabel(target, alias)}</span>`);

  out = out.replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, label, url) => {
    const href = safeUrl(url);
    if (!href) return label;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/(^|[\s(])_([^_\n]+)_/g, '$1<em>$2</em>');
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  out = out.replace(HIGHLIGHT_RE, '<span class="md-hl">$1</span>');   // v78: ==highlight==

  out = out.replace(/IC(\d+)/g, (_, i) => `<code>${spans[Number(i)]}</code>`);
  return out;
}

function codeBlockHtml({ lang, code, closed }) {
  const label = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : '';
  // v89: a mermaid block is still a plain code block here; diagram.js draws
  // it after insertion. Only a class is added, so the allowlist holds. Closed
  // fences only: one still streaming would fail to parse on every token.
  const cls = closed && lang.toLowerCase() === 'mermaid' ? 'code-block mermaid' : 'code-block';
  return `<div class="${cls}">${label}<button class="code-copy" type="button" aria-label="Copy code">Copy</button><pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`;
}

// --- fenced code -------------------------------------------------------------

const FENCE_OPEN = /^([ \t]*)(`{3,}|~{3,})(.*)$/;

/**
 * Replace fenced code blocks with placeholders, collecting them into `blocks`.
 *
 * Line-based, following CommonMark: a fence must start its own line, and only
 * a bare run of the same character, at least as long, closes it. A fence
 * marker mid-line (e.g. inside an inline code span) is text, and an inner
 * ```json can't close an outer ````markdown. An unclosed fence runs to the
 * end, which keeps a block that is still streaming rendered as code.
 */
function extractFences(src, blocks) {
  const lines = src.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(FENCE_OPEN);
    // A backtick fence's info string may not contain backticks.
    if (!open || (open[2][0] === '`' && open[3].includes('`'))) {
      out.push(lines[i]);
      continue;
    }
    const [, indent, marker, info] = open;
    const close = new RegExp(`^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`);
    const body = [];
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) {
      // Content is de-indented by the fence's own indent, so a fence nested
      // in a list item doesn't carry the list's indent into the code.
      let line = lines[j];
      for (let k = 0; k < indent.length && /[ \t]/.test(line[0] ?? ''); k++) line = line.slice(1);
      body.push(line);
      j++;
    }
    const lang = (info.trim().split(/\s+/)[0] ?? '').replace(/[^\w+-]/g, '');
    blocks.push({ lang, code: body.length ? `${body.join('\n')}\n` : '', closed: j < lines.length });
    // Keep the fence's indent so the renderer can tell a block nested in a
    // list item from one that ends the list.
    out.push(`${indent}CB${blocks.length - 1}`);
    i = j; // skip the closing fence (or run off the end if unclosed)
  }
  return out.join('\n');
}

// --- tables -----------------------------------------------------------------

// A delimiter row is the second line of a GFM table: pipes, dashes, colons.
function isDelimiterRow(line) {
  const t = line.trim();
  return t.includes('|') && t.includes('-') && /^[\s|:-]+$/.test(t);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function alignClass(spec) {
  const s = spec.trim();
  const left = s.startsWith(':');
  const right = s.endsWith(':');
  if (left && right) return ' class="ta-center"';
  if (right) return ' class="ta-right"';
  return '';
}

// --- lists ------------------------------------------------------------------

const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TASK_RE = /^\[([ xX])\]\s+(.*)$/;

function isListLine(line) {
  return UL_RE.test(line) || OL_RE.test(line);
}

export function renderMarkdown(src, { breaks = false } = {}) {
  if (!src) return '';

  // Pull fenced code out before escaping so its body is never treated as
  // markup, and so its contents can't be mistaken for tables or lists.
  const blocks = [];
  let text = extractFences(String(src), blocks);

  text = escapeHtml(text);

  const lines = text.split('\n');
  const html = [];
  let para = [];
  let quote = [];
  const listStack = [];
  let pendingBlank = false;

  const flushPara = () => {
    if (!para.length) return;
    // `breaks` preserves single newlines, which matters for text a person
    // typed by hand — losing their line breaks reads as a wall of prose.
    html.push(`<p>${inline(para.join(breaks ? '\n' : ' ')).replace(/\n/g, '<br>')}</p>`);
    para = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    // v78: Obsidian callouts, `> [!type] Title`. The type only ever picks one
    // of a fixed set of class names (calloutFamily), never raw text.
    const callout = quote[0].match(CALLOUT_RE);
    if (callout) {
      const [, type, , title] = callout;
      const body = quote.slice(1).join(' ').trim();
      html.push(`<div class="callout callout-${calloutFamily(type)}"><div class="callout-title">${inline(calloutTitle(type, title))}</div>${
        body ? `<div class="callout-body">${inline(body)}</div>` : ''}</div>`);
    } else {
      html.push(`<blockquote>${inline(quote.join(' '))}</blockquote>`);
    }
    quote = [];
  };
  const closeLists = () => {
    while (listStack.length) html.push('</li>', `</${listStack.pop().type}>`);
  };
  const flushAll = () => {
    flushPara();
    flushQuote();
    closeLists();
  };

  /**
   * Emit one list item, opening or closing nested lists as the indent moves.
   * The parent <li> deliberately stays open while a nested list is inside it,
   * which is what keeps an interrupted ordered list numbering continuously.
   */
  // An ordered list keeps its first number, so steps split by an unindented
  // code block carry on at 2 instead of restarting at 1. Digits only.
  const openTag = (type, start) =>
    type === 'ol' && start > 1 ? `<ol start="${start}">` : `<${type}>`;

  const pushItem = (indent, type, content, start = 1) => {
    flushPara();
    flushQuote();

    while (listStack.length && indent < listStack[listStack.length - 1].indent) {
      html.push('</li>', `</${listStack.pop().type}>`);
    }

    const top = listStack[listStack.length - 1];
    if (!top || indent > top.indent) {
      listStack.push({ type, indent });
      html.push(openTag(type, start));
    } else {
      html.push('</li>');
      if (top.type !== type) {
        html.push(`</${listStack.pop().type}>`);
        listStack.push({ type, indent });
        html.push(openTag(type, start));
      }
    }

    const task = content.match(TASK_RE);
    if (task) {
      const done = task[1].toLowerCase() === 'x';
      html.push(
        `<li class="task"><span class="check${done ? ' on' : ''}" aria-hidden="true"></span>${inline(task[2])}`,
      );
    } else {
      html.push(`<li>${inline(content)}`);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');

    if (!line.trim()) {
      flushPara();
      flushQuote();
      // Don't close lists yet: a blank line between items is a loose list, not
      // the end of one. Decide once the next content line arrives.
      pendingBlank = true;
      continue;
    }

    const cb = line.trim().match(/^CB(\d+)$/);
    // An indented code block under an open list belongs to the current item.
    // Closing the list here instead made the next item restart at 1.
    const nested = listStack.length > 0 && /^\s{2,}/.test(line);

    if (pendingBlank) {
      pendingBlank = false;
      if (!isListLine(line) && !(cb && nested)) closeLists();
    }

    if (cb) {
      if (nested) {
        flushPara();
        flushQuote();
      } else {
        flushAll();
      }
      html.push(codeBlockHtml(blocks[Number(cb[1])]));
      continue;
    }

    // Table: a row of pipes immediately followed by a delimiter row.
    if (line.includes('|') && i + 1 < lines.length && isDelimiterRow(lines[i + 1])) {
      flushAll();
      const header = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map(alignClass);
      const body = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
        body.push(splitRow(lines[j]));
        j++;
      }
      i = j - 1;

      const head = header
        .map((c, n) => `<th${aligns[n] ?? ''}>${inline(c)}</th>`)
        .join('');
      const rows = body
        .map((cells) => {
          const tds = header
            .map((_, n) => `<td${aligns[n] ?? ''}>${inline(cells[n] ?? '')}</td>`)
            .join('');
          return `<tr>${tds}</tr>`;
        })
        .join('');
      // Wrapped so a wide table scrolls inside itself instead of forcing the
      // whole page to scroll sideways on a phone.
      html.push(
        `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`,
      );
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushAll();
      html.push('<hr>');
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = Math.min(heading[1].length + 1, 6); // demote: h1 is the app title
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    const quoted = line.match(/^&gt;\s?(.*)$/);
    if (quoted) {
      flushPara();
      closeLists();
      quote.push(quoted[1]);
      continue;
    }

    const ul = line.match(UL_RE);
    if (ul) {
      pushItem(ul[1].length, 'ul', ul[2]);
      continue;
    }

    const ol = line.match(OL_RE);
    if (ol) {
      pushItem(ol[1].length, 'ol', ol[3], Number(ol[2]));
      continue;
    }

    // Continuation text indented under a list item belongs to that item.
    if (listStack.length && /^\s{2,}/.test(lines[i])) {
      html.push(` ${inline(line.trim())}`);
      continue;
    }

    flushQuote();
    closeLists();
    para.push(line.trim());
  }

  flushAll();

  // Any code block that landed mid-paragraph (e.g. indented inside a list)
  // still needs rendering rather than leaking its placeholder as text.
  return html.join('').replace(/CB(\d+)/g, (_, i) => codeBlockHtml(blocks[Number(i)]));
}
