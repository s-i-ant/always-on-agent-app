# Third-party notices

Always-on Agent App is MIT-licensed (see `LICENSE`). It redistributes the
components below, each under its own licence.

## Bundled in this repository

### CodeMirror 6 — `public/vendor/cm6.js`

The message box's editor. `public/vendor/cm6.js` is a minified bundle of the
packages below, built by `vendor/codemirror/build.sh` from the versions pinned
in `vendor/codemirror/package-lock.json`. All are MIT-licensed.

| Package | Version | Copyright |
|---|---|---|
| `@codemirror/commands` | 6.8.1 | (C) 2018-2021 Marijn Haverbeke and others |
| `@codemirror/language` | 6.11.0 | (C) 2018-2021 Marijn Haverbeke and others |
| `@codemirror/state` | 6.5.2 | (C) 2018-2021 Marijn Haverbeke and others |
| `@codemirror/view` | 6.36.8 | (C) 2018-2021 Marijn Haverbeke and others |
| `@lezer/common` | 1.5.3 | (C) 2018 Marijn Haverbeke and others |
| `@lezer/highlight` | 1.2.5 | (C) 2018 Marijn Haverbeke and others |
| `@lezer/lr` | 1.4.10 | (C) 2018 Marijn Haverbeke and others |
| `@lezer/markdown` | 1.4.3 | (C) 2020 Marijn Haverbeke and others |
| `@marijn/find-cluster-break` | 1.0.4 | (C) 2024 Marijn Haverbeke |
| `style-mod` | 4.1.4 | (C) 2018 Marijn Haverbeke and others |
| `w3c-keyname` | 2.2.8 | (C) 2016 Marijn Haverbeke and others |

Each package is under the MIT licence below, with the copyright line given in the table (Marijn Haverbeke <marijn@haverbeke.berlin>):

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Mermaid — `public/vendor/mermaid.min.js`

Mermaid 12.1.0's own prebuilt single-file bundle (`dist/mermaid.min.js`), copied
unchanged by `vendor/mermaid/build.sh` from the version pinned in
`vendor/mermaid/package-lock.json`. It draws ```` ```mermaid ```` blocks as diagrams
and is loaded only when a chat shows one.

The bundle embeds Mermaid's dependency tree: 117 packages under MIT (69), ISC (33),
Apache-2.0 (6), BSD-3-Clause (6), EPL-2.0 (1), Unlicense (1) and DOMPurify, which is
dual-licensed MPL-2.0 OR Apache-2.0 and used here under Apache-2.0. Every package,
its version and the full licence text it ships are in
[`public/vendor/mermaid.LICENSES.txt`](public/vendor/mermaid.LICENSES.txt).

### Fonts — `public/fonts/`

Literata, Inter, Atkinson Hyperlegible Next, IBM Plex Sans and Space Grotesk,
each under the SIL Open Font License 1.1. The full licence for each ships
beside it; sources and notes are in `public/fonts/README.md`.

## Installed from npm, not bundled

`npm ci` installs these into `node_modules/`, which is not part of the
repository. They are listed so you know what you are agreeing to.

| Package | Licence |
|---|---|
| `@anthropic-ai/claude-agent-sdk` | Anthropic's terms — see the package's `LICENSE.md` |
| `web-push` | MPL-2.0 |
| `zod` | MIT |
