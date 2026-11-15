/**
 * Security + formatting audit for public/md.js.
 *
 * md.js renders model output into innerHTML, so it is the one place in this
 * app where untrusted text becomes markup. Run this after ANY change to it:
 *
 *   node tools/audit-md.js
 *
 * The audit asserts that no tag, attribute or href scheme outside the
 * allowlist can survive rendering, whatever the input.
 */
import { renderMarkdown } from '../public/md.js';

const ALLOWED_TAGS = new Set([
  'p', 'strong', 'em', 'del', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote',
  'hr', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'div', 'span', 'button', 'br',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
]);
const ALLOWED_ATTRS = new Set(['href', 'target', 'rel', 'class', 'type', 'aria-label', 'aria-hidden', 'start']);

const ATTACKS = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<svg/onload=alert(1)>',
  '<iframe src=//evil></iframe>',
  '[a](javascript:alert(1))',
  '[b](JaVaScRiPt:alert(1))',
  '[c](vbscript:msgbox(1))',
  '[d](data:text/html,<script>alert(1)</script>)',
  '[e](https://a.com" onmouseover="alert(1))',
  '**<b onclick=alert(1)>x</b>**',
  '`<script>x</script>`',
  '| <script>a</script> | b |\n|---|---|\n| <img src=x onerror=y> | d |',
  '- [x] <script>alert(1)</script>',
  '> <script>alert(1)</script>',
  '# <img src=x onerror=alert(1)>',
  '```\n<script>alert(1)</script>\n```',
  '7. <img src=x onerror=alert(1)>',
  '99999999999999999999. x',
  // v78: Obsidian syntax.
  '==<img src=x onerror=alert(1)>==',
  '[[<script>alert(1)</script>]]',
  '[[a|<img src=x onerror=y>]]',
  '[[x" onclick="y]]',
  '> [!note" onclick="alert(1)] t',
  '> [!warning] <script>alert(1)</script>\n> <img src=x onerror=y>',
  '> [!x] [a](javascript:alert(1))',
  // v89: mermaid blocks get a class; the source stays escaped code.
  '```mermaid\nflowchart LR\n  A["<img src=x onerror=alert(1)>"] --> B\n```',
  '```mermaid" onclick="alert(1)\nx\n```',
];

let failures = 0;

for (const src of ATTACKS) {
  const out = renderMarkdown(src);
  for (const m of out.matchAll(/<\/?([a-zA-Z][\w-]*)((?:[^>"]|"[^"]*")*)>/g)) {
    const tag = m[1].toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      console.error(`FAIL tag <${tag}> from: ${JSON.stringify(src)}`);
      failures++;
    }
    for (const a of m[2].matchAll(/([\w-]+)\s*=/g)) {
      if (!ALLOWED_ATTRS.has(a[1].toLowerCase())) {
        console.error(`FAIL attr ${a[1]} from: ${JSON.stringify(src)}`);
        failures++;
      }
    }
  }
  for (const st of out.matchAll(/start="([^"]*)"/g)) {
    if (!/^\d+$/.test(st[1])) {
      console.error(`FAIL start ${st[1]} from: ${JSON.stringify(src)}`);
      failures++;
    }
  }
  for (const h of out.matchAll(/href="([^"]*)"/g)) {
    if (!/^(https?:|mailto:|#|\/)/i.test(h[1])) {
      console.error(`FAIL href ${h[1]} from: ${JSON.stringify(src)}`);
      failures++;
    }
  }
  if (/CB\d+/.test(out.replace(/<[^>]*>/g, ''))) {
    console.error(`FAIL leaked code placeholder from: ${JSON.stringify(src)}`);
    failures++;
  }
}

// Formatting regressions: [input, substring the output must contain].
const SHAPES = [
  // v59: a fence marker inside inline code must not open a code block.
  ['paste the ```` ```text ```` fence\n\n```json\n{}\n```\n\nafter', '<code>```text</code> fence'],
  ['paste the ```` ```text ```` fence\n\n```json\n{}\n```\n\nafter', '<p>after</p>'],
  // An inner fence must not close a longer outer one.
  ['````md\n```json\n{}\n```\n````\nafter', '```json\n{}\n```</code></pre></div><p>after</p>'],
  // v60: an indented code block stays inside its list item, so numbering continues.
  ['1. a\n   ```\n   x\n   ```\n2. b', '</code></pre></div></li><li>b</li></ol>'],
  // An unindented one ends the list; the next list resumes at its own number.
  ['1. a\n\n```\nx\n```\n\n2. b', '<ol start="2"><li>b'],
  // v78: highlight, wikilinks, callouts (shared rules in mdsyntax.js).
  ['a ==hi== b', '<span class="md-hl">hi</span>'],
  ['==a== ==b==', '<span class="md-hl">a</span> <span class="md-hl">b</span>'],
  ['a == b == c', '<p>a == b == c</p>'],
  ['`==no==`', '<code>==no==</code>'],
  ['[[Note]] [[dir/n|Alias]]', '<span class="md-wiki">Note</span> <span class="md-wiki">Alias</span>'],
  ['> [!warning] Careful\n> body', '<div class="callout callout-warning"><div class="callout-title">Careful</div><div class="callout-body">body</div></div>'],
  ['> [!faq]\n> x', '<div class="callout callout-question"><div class="callout-title">Faq</div>'],
  ['> [!nonsense] t', 'class="callout callout-note"'],
  ['> plain', '<blockquote>plain</blockquote>'],
  // v89: only a closed mermaid fence is tagged for diagram.js; one still
  // streaming stays plain code.
  ['```mermaid\nflowchart LR\n```', '<div class="code-block mermaid"><span class="code-lang">mermaid</span>'],
  ['```Mermaid\nx\n```', '<div class="code-block mermaid">'],
  ['```mermaid\nflowchart LR', '<div class="code-block"><span class="code-lang">mermaid</span>'],
  ['```js\nx\n```', '<div class="code-block"><span class="code-lang">js</span>'],
];
for (const [src, want] of SHAPES) {
  if (!renderMarkdown(src).includes(want)) {
    console.error(`FAIL shape: ${JSON.stringify(src)} lacks ${JSON.stringify(want)}`);
    failures++;
  }
}

console.log(
  failures === 0
    ? `PASS: ${ATTACKS.length} payloads rendered inert (no unsafe tag, attribute or href scheme)`
    : `FAIL: ${failures} violations`,
);
process.exit(failures === 0 ? 0 : 1);
