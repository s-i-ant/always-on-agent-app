/**
 * Obsidian syntax the chat renderer (md.js) and the composer (editor.js) both
 * understand, defined once so the two can't drift apart (v78).
 *
 * Everything here is pattern and naming only — no markup. md.js still escapes
 * before it adds any, and tools/audit-md.js checks what it emits.
 */

/** `==highlight==` — not across lines, not `===` runs, no space just inside (so `a == b == c` stays prose). */
export const HIGHLIGHT_RE = /(?<!=)==(?!=)([^=\s](?:[^\n]*?[^=\s])??)(?<!=)==(?!=)/g;

/** `[[target]]` or `[[target|alias]]`. Group 1 target, group 2 alias. */
export const WIKILINK_RE = /\[\[([^[\]|\n]+)(?:\|([^[\]\n]+))?\]\]/g;

/** First line of a callout, after the `>`: `[!type]`, optional fold sign, optional title. */
export const CALLOUT_RE = /^\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*(.*)$/;

/** What a wikilink shows: its alias, else the target. */
export function wikiLabel(target, alias) {
  return (alias ?? target).trim();
}

/*
 * Obsidian's callout types and their aliases, folded into the families that
 * get a colour. Unknown types render as `note`, as Obsidian does.
 */
const CALLOUT_FAMILY = {
  note: 'note',
  abstract: 'abstract', summary: 'abstract', tldr: 'abstract',
  info: 'info', todo: 'info',
  tip: 'tip', hint: 'tip', important: 'tip',
  success: 'success', check: 'success', done: 'success',
  question: 'question', help: 'question', faq: 'question',
  warning: 'warning', caution: 'warning', attention: 'warning',
  failure: 'danger', fail: 'danger', missing: 'danger', danger: 'danger', error: 'danger', bug: 'danger',
  example: 'example',
  quote: 'quote', cite: 'quote',
};

/** Colour family for a callout type: one of a fixed set, safe as a class name. */
export function calloutFamily(type) {
  return CALLOUT_FAMILY[String(type).toLowerCase()] ?? 'note';
}

/** The title a callout shows when none is written: its type, capitalised. */
export function calloutTitle(type, title) {
  const t = String(title ?? '').trim();
  if (t) return t;
  const s = String(type).toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
