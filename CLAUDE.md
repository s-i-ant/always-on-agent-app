# Always-on Agent App — implementation notes

Server and PWA for Always-on Agent App (AAA): a self-hosted interface for Claude Code, on every device, organised around what needs you.
This file records every non-obvious decision against the code it concerns, usually with the
defect that caused it. User-facing documentation is in `README.md` and `docs/`.

## Runtime

Runs on the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`, pinned exactly —
it is paired with a CLI version and a floating range would drift from the installed
binary). Installed with `--omit=optional` so the 255 MB CLI the SDK bundles is skipped;
`pathToClaudeCodeExecutable` points at the installed `claude` (`AAA_CLAUDE_BIN`) instead, so the app
and the terminal never diverge. That keeps `node_modules` at ~49 MB.

## Session lifecycle

One `query()` spans a **conversation**, not a message. The old design spawned
`claude -p --resume` per turn, reloading the transcript and re-warming the prompt cache
each time. Measured 2026-09-02: second turn took **4602 ms** spawning per message versus
**1510 ms** on a persistent session.

`Session` owns the SDK handle and an `inbox` the generator pulls from; `Run` is still one
turn, so the SSE contract the client depends on (`session` / `claude` / `done` / `stopping`,
each with a monotonic seq and replay buffer) is unchanged.

**A message must never be pushed without a Run to own it.** `consume()` used to drop every
message when `session.currentRun` was null, so an un-owned push silently discarded the whole
answer — the first bug in this design. `startRun` queues behind a live turn; `steerRun`
creates its own Run before pushing.

**Background agents (v52).** `routeMessage()` now picks the owner. A background agent's
traffic goes to `session.bgRun`, which is created when a turn ends with agents still
running and handed to the client as `done.backgroundRunId`. It's promoted to the current
turn when Claude follows up on its own. Only status noise between turns, with no
background run, is still dropped. Membership comes from `background_tasks_changed`; don't
pair `task_*` edges for it, since the SDK documents that a missed bookend wedges the state.
`session_state_changed` would be authoritative, but it only emits with
`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, and ending turns on it would block your
messages behind a running agent. Code: `routeMessage()` in `lib/runs.js`.

### Steering

Queueing does **not** interrupt: the model finishes its current answer and only then reads
the next input, so a plain queue is type-ahead. `steerRun` therefore calls
`handle.interrupt()` by default, which ends the current turn without a `result` — the run is
closed by the `system/interrupted` message instead. In the UI, typing while a turn is
running turns the stop button back into a send button.

## Hard rules

- ~~**Zero runtime dependencies**~~ — superseded 2026-09-02 by the Agent SDK migration,
  approved after an evidence-based assessment. Kept here for the reasoning: the original
  build used Node built-ins only, because a third-party alternative evaluated first shipped
  14 CVEs on first install and then broke on someone else's release cadence. Weigh any new
  dependency on its merits; there are three (`@anthropic-ai/claude-agent-sdk`, `web-push`, and `zod` for the
  Steps tool schemas).
- **One vendored client library: CodeMirror 6**, for the live-preview message box. It is
  a build-time dependency only: `vendor/codemirror/` pins the versions
  (`package-lock.json`) and `build.sh` bundles them into `public/vendor/cm6.js`, which is
  committed, so deploying needs no extra build step. The server stays free of client code.
  Chosen over a hand-rolled `contenteditable` because iOS caret, dictation and autocorrect
  handling is where hand-rolled editors fail. Licences: `THIRD_PARTY_NOTICES.md`.
- **Header providers bind loopback only.** `tailscale` and `cloudflare-access` trust a
  header their proxy sets, which is only safe when the proxy is the sole route in.
  `lib/auth/index.js` refuses to start them on any other `AAA_HOST`.
- **The password provider never runs in the clear.** A non-loopback bind needs
  `AAA_TLS_CERT`/`AAA_TLS_KEY` or `AAA_BEHIND_TLS_PROXY=1`; start-up refuses otherwise.
- **Never pass the prompt via argv.** It goes over stdin, so long messages can't hit `ARG_MAX`.

## API

All `/api/*` routes except `/api/auth/*` require `authenticate(req)` from `lib/auth/` to
return an identity. Static assets are served unauthenticated so the PWA shell, manifest,
service worker and sign-in screen can load (and so a refused visitor sees an explanation
rather than a blank page). Unauthenticated requests get `401`; cross-site ones `403`.

| Route | Method | Notes |
|---|---|---|
| `/api/status` | GET | Identity, config, active runs |
| `/api/sessions` | GET | Session list, newest first, cached by mtime+size |
| `/api/sessions/:id` | GET | Full parsed transcript |
| `/api/chat` | POST | `{message, sessionId?, model?, permissionMode?}` → `202` + run summary |
| `/api/chat/stream` | GET | `?id=<runId>` — SSE. Honours `Last-Event-ID` / `?since=` |
| `/api/chat/stop` | POST | `{runId}` — SIGTERM, then SIGKILL after 4s |
| `/api/files` | GET | `?dir=<workspace-relative>` — browse the workspace |
| `/api/files/download` | GET | `?path=<workspace-relative>` — stream a file as an attachment |
| `/api/upload` | POST | Raw body, name in `X-Filename` (percent-encoded) → saves to `AAA_UPLOAD_DIR` |
| `/api/sessions/:id/name` | POST | `{name}` — rename a chat; empty string reverts to the derived title |
| `/api/auth/state` | GET | `{provider, authenticated, canSignIn}` — unauthenticated |
| `/api/auth/login` | POST | `{password}` — password provider only; sets the session cookie |
| `/api/auth/logout` | POST | Password provider only; revokes this session |

**Deviation from the spec:** the spec named a separate `/api/chat/resume` endpoint. Implemented
instead as `POST /api/chat` (create) + `GET /api/chat/stream` (attach), because EventSource is
GET-only and resends `Last-Event-ID` automatically on reconnect — so browser-native reconnection
does the replay for free. Same behaviour, less client code.

## Access providers

`lib/auth/index.js` is the only code that decides who a request is; everything else calls
`authenticate(req)`. `AAA_AUTH_PROVIDER` picks one of `tailscale.js`,
`cloudflare-access.js`, `password.js`. Start-up refuses, listing every problem at once, when
the configuration is incomplete or unsafe (`startupErrors()`).

- **One allowed identity, never a list.** The app runs on one person's Claude sign-in;
  Anthropic's Consumer Terms §2 forbid making an account available to anyone else.
- **Cross-site guard applies to every provider.** An identity proxy authenticates *any*
  request the browser sends, including a form post from a hostile page (no CORS preflight
  for `text/plain`). A non-GET with a mismatched `Origin` is refused. `X-Forwarded-Host` is
  honoured because proxies rewrite `Host`. Pages are also sent `frame-ancestors 'none'`.
- **Cloudflare: never trust the email header.** Identity comes only from the JWT in
  `Cf-Access-Jwt-Assertion`: algorithm pinned to RS256 (the token never chooses), key looked
  up by `kid` from the team's certs endpoint (keys rotate), `aud`/`iss`/`exp`/`nbf` checked.
  An unknown `kid` refetches at most once a minute, so forged tokens can't make the server
  hammer Cloudflare.
- **Password: scrypt N=2^17, r=8, p=1** (OWASP's recommendation), constant-time compare.
  Sessions are 32 random bytes; only their SHA-256 is stored, so a leaked `data/` does not
  hand over live sessions. Expiry is server-side and sliding (`AAA_SESSION_TTL_DAYS`); the
  cookie's own Max-Age is deliberately long.
- **Changing the password signs everyone out without a restart.** `set-password` runs in
  another process, so the server notices via the password file's mtime and drops its
  in-memory sessions. Login and logout check it too — otherwise a login after a password
  change would re-save the revoked sessions.
- **Lockout is in memory**: 5 failures per client or 20 overall per 15 minutes. A restart
  clears it, which an attacker can't trigger. Behind a proxy every client is the proxy, so
  `X-Forwarded-For` is used only when `AAA_BEHIND_TLS_PROXY=1` says a proxy set it.


Every event carries a monotonic `seq`, retained per run in an in-memory buffer. This is what
makes a locked phone lossless: the child keeps running server-side, and the client replays from
its last seen seq. Buffers are dropped `RUN_TTL_MS` after the run finishes.

SSE event types: `claude` (raw passthrough), `session`, `stopping`, `done`, `notice`,
`parse_error`, `fatal`.

`claude` events are Claude Code's own stream-json records, passed through verbatim so the client
decides rendering. Types seen in practice: `rate_limit_event`, `system` (`subtype: init` carries
session_id/cwd/mcp_servers; also `status`, `thinking_tokens`), `stream_event` (the token-level
deltas — `text_delta`, `thinking_delta`), `assistant` (whole-message snapshots), and the terminal
result record (`total_cost_usd`, `permission_denials`).

Only `signature_delta` is filtered out — large base64, useless to the UI.

## MCP tools in non-interactive mode

Non-interactive `claude -p` cannot answer a permission prompt, so MCP tool calls are
refused unless explicitly allowlisted. Verified 2026-08-23:

| Approach | Outcome |
|---|---|
| `--permission-mode acceptEdits` | MCP denied |
| `--permission-mode auto` | MCP denied (contrary to what the docs imply) |
| `--allowedTools "mcp__<server>__*"` | works |
| `--allowedTools "mcp__*"` | denied — wildcards are per-server only |

Argument form matters. Only a **single flag with a comma-separated list** works:

- `--allowedTools "a,b"` — correct
- `--allowedTools "a" "b"` — the variadic swallows the next argument; Bash then gets denied
- `--allowedTools "a" --allowedTools "b"` — last one wins, earlier patterns lost

Bash stays denied under `acceptEdits` even with MCP allowlisted, which is the intended
posture: MCP opens, shell does not.

Server name → prefix is the display name with non-alphanumerics replaced by `_`
("claude.ai Google Drive" → `mcp__claude_ai_Google_Drive__*`). claude.ai connectors
additionally need authorising in claude.ai connector settings before they work at all —
allowlisting alone is not enough for those. The allowlist is `AAA_ALLOWED_MCP_SERVERS`.

## Spawn contract

```
claude -p --output-format stream-json --verbose --include-partial-messages
       --permission-mode <mode> [--model <m>] [--resume <sessionId>]
```
with `cwd` = the workspace. `--include-partial-messages` is what yields token-by-token deltas;
without it, assistant messages arrive only as complete blocks.

`CLAUDECODE` and `CLAUDE_CODE_*` are stripped from the child env so a server launched from
inside a Claude Code session doesn't confuse its child.

## Client

`public/` is the PWA. No build step — ES modules served directly.

**`md.js` renders model output into `innerHTML`.** It escapes HTML *before* introducing
any markup and scheme-checks link hrefs. Never reorder those steps. Alignment and state
are emitted as classes, never a `style` attribute, so the output stays inside a tight
allowlist.

**Run `node tools/audit-md.js` after any change to `md.js`.** It asserts no tag,
attribute or href scheme outside the allowlist can survive rendering, and that code-block
placeholders never leak as text.

Supported: headings, bold/italic/strike, inline code, fenced code with language label and
copy button, links, blockquotes, hr, ordered/unordered lists **with nesting**, task-list
checkboxes, and GFM pipe tables with alignment. Not supported: syntax highlighting,
reference links, footnotes, inline HTML (deliberately — it is escaped).

Lists use an indent stack so a nested list sits inside its parent `<li>`, which is what
keeps an interrupted ordered list numbering continuously instead of restarting at 1. A
blank line does not close a list (loose lists); the decision is deferred to the next
content line.

**Service worker is device-first with versioned files (v99).** `server.js` rewrites
`index.html` per request: `/app.css` and every `.js` in `public/` and `public/vendor/`
(not `sw.js`, not Mermaid) become `/x.js?v=<mtime+size>`, with an import map
(unversioned specifier → versioned URL, so `import './md.js'` picks it up) and
modulepreload links. A `?v=` request whose stamp matches today's file is served
`immutable` with `X-Asset-Version`; a stale stamp gets today's file, `no-cache`, and the
worker won't cache it. The worker serves `/` from the cache, re-fetches it behind every
launch (and on `{type:'check'}` from the app when it returns to the foreground — an iOS app
held in memory never navigates), downloads any new versions **before** storing the new
page, prunes old ones, and posts `shell-updated`. The app reloads quietly within 10 s of
launch with no draft, no stream and no dialog; otherwise shows `#updateStrip`.

- Network-first was v1–v98's answer to "every change needed two relaunches" (cache-first
  served the old `app.js`). Versioned URLs plus the update message are the fix that keeps
  launches local. **Don't go back to unversioned cache-first.**
- **No `CACHE` bump per release** any more — an edited file is a new URL. Bump it only when
  `sw.js`'s strategy changes.
- The `message` listener is registered **at the very top of `app.js`**, before the editor's
  top-level await. Registered later, the worker's message arrived before it and was lost
  (found headless: the page never reloaded into the build it had downloaded).
- `index.html` from an older cache can meet a newer `app.js` for one launch: new elements
  are looked up with `?.` (`updateStrip`, `tabLog`).

Streaming render is throttled to ~90ms rather than per-token, so a long response doesn't
re-parse markdown on every delta.

## Files

`lib/files.js` is the only path from a URL parameter to the filesystem. `resolveInWorkspace()`
resolves first and *then* checks containment — prefix-checking raw input is defeated by
`..` and percent-encoding. It also refuses any path containing a hidden segment, which
keeps tool and editor state (`.git/`, `.obsidian/`) off limits.

Uploads go to `AAA_UPLOAD_DIR` (default `uploads/`), relative to the workspace. Filenames are reduced to a basename,
stripped of control characters and exotic bytes, refused a leading dot, and suffixed
`-1`, `-2`… rather than ever overwriting an existing note.

Attachments are handed to Claude as workspace-relative paths appended to the message, which
resolve directly because the session's cwd is the workspace root.

Note: iPhone photos may arrive as HEIC, which Claude Code's Read tool may not decode —
Safari usually converts to JPEG when picking from the photo library, but not always.

## App sessions are invisible to the terminal `/resume` picker

**Chats created in this app do not appear in Claude Code's interactive picker**, and that
cannot be fixed from here. `claude -p` marks every record `entrypoint: sdk-cli` /
`promptSource: sdk`; interactive sessions carry `entrypoint: cli`. The picker lists only
the latter. Verified across all 55 sessions on this machine — the correlation is exact
(43 SDK-only, all app-created, none listed).

The `-p` flag *is* what makes a run an SDK session, so there's no invocation that avoids
it. Do not forge a `cli` record into a transcript to fake it: that fabricates Claude Code's
own data structures.

What works:

- `claude --resume <full-session-id>` bypasses the picker and resumes normally. The
  Settings sheet shows the current chat's full id with a button that copies exactly this
  command.
- Sessions **started** in the terminal keep their `cli` entrypoint and stay listed even
  after being continued from the app, so cross-device work is best started at the desk.

This is a real gap against the original spec's "browsable and resumable from terminal and
PWA": it holds in the app, and terminal→app works, but app→terminal-picker does not.

## Directory permissions — why the app can edit itself

Every run is spawned with `--add-dir` for each entry in `AAA_EXTRA_DIRS`. Without it the run's
only allowed directory is the workspace, so a write to, say, this app's own source needs approval — and
`claude -p` is non-interactive, so there is nobody to approve it and the write is denied.

This produced a long-running misdiagnosis: permissions appeared to "reset" at random when
in fact they tracked **which client the message came from**. Terminal messages inherited an
interactive session's `/add-dir` and permission mode; messages from the app did not. Same
root cause as the MCP denials, and the same shape of fix.

## Chat metadata

The sidecar is `{ id: { name, autoTitle, autoTitleTurns, archived, pinned, todoFile, project, part, side, prevSession, loose, … } }`. It began as a flat
`{ id: "name" }`, so `normaliseEntry()` upgrades old entries on read and the file is
rewritten on the next change — an existing file keeps working.

`setSessionMeta()` patches only the supplied keys, so renaming never clears an archive flag
and archiving never drops a name. `POST /api/sessions/:id/meta` is the general endpoint;
`/name` remains as a thin wrapper.

The Chats view sorts into Open, Pinned, then date buckets (Today / Yesterday / Previous 7
days / Previous 30 days / Older). **Groups are retired (v70)**: 0 of 70 chats used one, so
Projects replaced them (§ Projects). An old `group` field is still read harmlessly and
returned by the API; the UI no longer sets or shows it. Chats with
zero messages are hidden — aborted runs leave empty transcripts that are noise, not
history. Archived chats are hidden behind a toggle rather than deleted; **nothing here ever
removes a transcript.**

## Chat renaming

Custom names live in `data/session-names.json`, a sidecar keyed by session id. Names are
applied *after* the summary cache lookup, so a rename appears immediately without
re-parsing transcripts. An empty name deletes the entry and the default name returns.

**Claude Code titles sessions itself** with an `ai-title` record, appended on every turn
(96 records in one long conversation), and honours a user-set `custom-title` — the record
the terminal's `/rename` writes — above it:

```json
{"type":"ai-title","aiTitle":"Contractor rate comparison","sessionId":"d92603e3-…"}
{"type":"custom-title","customTitle":"Rate comparison","sessionId":"d92603e3-…"}
```

App renames are mirrored with the Agent SDK's documented `renameSession()`, which writes
the `custom-title` record, so `claude --resume` shows the same name. Verified against a
live session: renamed while its process was running, then sent another turn — the custom
title held, and `getSessionInfo()` reported it.

An earlier version appended an `ai-title` by hand. It was superseded at the next turn,
because Claude Code appends its own `ai-title` every turn and the last one wins.

**Clearing a name.** The SDK has no "remove custom title" and rejects an empty one. So a
cleared name writes the title the app now shows — the generated `autoTitle`, else
`deriveTitle()` — as the custom title. App and terminal then agree on the default, but it
is pinned in the terminal: later auto-titles won't replace it there. A new `autoTitle` is
mirrored the same way while the chat has no custom name.

### Default names

**A title is resolved as `name ?? autoTitle ?? deriveTitle(…)`**, in `listSessions`,
`getSession` and `sessionTitle` alike, and clearing a custom name deletes only `name`.

`lib/titles.js` names a chat with Haiku after its first turn, and once more when it reaches
three human turns (`autoTitleTurns` records the stage). Existing chats are named lazily from
`getSession()` — never from the list, so opening the drawer can't set off dozens of calls.
A custom name stops both.

- **Why not Claude Code's own `ai-title`.** It titles once from the first message and never
  revisits: an interrupted "@ac" produced a bare folder path as the title. It now ranks below a
  compaction summary in `deriveTitle()` and is only a stop-gap until `autoTitle` arrives.
- **The call must not create a chat.** `query()` with `persistSession: false` (no
  transcript — with the default every title would appear as a chat of its own),
  `tools: []`, `settingSources: []`, `maxTurns: 1`, cwd `DATA_DIR`. Verified: no transcript
  written. About 10 s, off the turn's critical path.
- **Only substantive messages are shown to the model** (`substantiveText()`): `@path`
  mentions, a leading slash command, interrupt markers and the appended attachment and task
  blocks are stripped. Without this a chat that opened with "@ac" was titled from noise.
- **The free fallback** is `cleanFirstMessage()`: the first substantive human message.

Failures (no transcript yet, SDK error) are logged and never block a rename; the sidecar
stays the app's source of truth.

## Steps (v76) — the shared build runbook

**Replaces My tasks.** Claude writes the steps the user must run; they tick them off across
chats; Claude amends the ones not done. Format and storage are the v57 task file (below)
with these changes:

- **Heading `## Steps`** (`## My tasks` still read). H1 `# Steps — …`.
- **Step metadata in a trailing comment**: `- [ ] Title <!-- step id=k3f9 changed=new by=claude -->`.
  Ids (3–12 `[a-z0-9]`) are assigned on every write (`assignIds`); a title can't contain
  `<!--`/`-->` (`cleanItem` strips them), so it can't forge metadata.
- **Body = the indented lines under a step** (the v57 "notes"), dedented on read, written
  indented `2 × (depth + 1)` so Markdown keeps code fences inside the list item. An item
  sent with `body` replaces those lines; without, they travel by `key` as before.
- **Which list** (`listIdFor`, pure): `project` → `project--<id>`; else sidecar `steps`
  (inherited; set on fork in `server.js` and by the client's `inheritSteps` on New chat
  outside a project); else the chat's own id. Project files are
  `TODOS_DIR/project--<encodeURIComponent(id)>.md`, app storage only (saving into the workspace
  is for a chat's own list only). Counts (`openTodoCounts`) are per list; `listSessions` maps each chat to its
  list, so every project chat shows the project's count — the project card takes the max.
- **Shared files have no "Claude's plan" section** (`claude: undefined`); the API still
  returns the chat's own plan. `refreshClaudePlan` skips chats on a shared list.
- **First open of a project list** imports its chats' open tasks once (`importProjectSteps`).
- **Marks**: tools set `changed`; a human PUT clears it on ticked or edited steps
  (`humanEdits`), and `by=claude` survives only while the step stays done.
- **Claude's tools** (`lib/steps-tools.js`): in-process MCP server `steps`, one per SDK
  session (`buildOptions`), allowlisted `mcp__steps__*`: `read`, `add`, `update`,
  `replace_pending`, `remove`, `done`. Pure ops (`opAdd` …) throw `StepError` to refuse —
  **done steps never change**; new steps never go above a done step. The list is resolved at
  call time from `session.sessionId`.
- **System prompt**: `{ type: 'preset', preset: 'claude_code', append: STEPS_PROMPT }`.
  Verified 2026-10-04 by live run: omitting `systemPrompt` ALSO gets Claude Code's prompt
  (the CLI fills it in) — so this only adds the append. Reading the minified SDK alone
  suggested otherwise; trust the live run.
- **`[Steps: …]` line**: `stepsStatusLine` appends what the user ticked/unticked since this
  device's last send (a summary on the first send) to the SENT text only. Stripped from the
  bubble on reload (`STEPS_LINE_RE` in `hydrateMessages`) and from titles
  (`substantiveText`).
- **Order on a new chat's first message** (`rekey`): send `steps` / join the project FIRST,
  then `flushPendingTodos` — otherwise pre-typed steps land in the chat's own list.
- Verified live 2026-10-04: Haiku put a setup into Steps unprompted; with an error report,
  Sonnet inserted three fix steps after the last done step and said "continue from step 3";
  asked to change a done step, Claude reported it locked. Project list shared by 3 chats;
  forked chat inherited the list.
- **Done fold (v86)**: the run of done steps above the first open one folds into one
  `.steps-fold` row when it's 2+ long (`doneRunLength`); done steps after the first open one
  stay in place. `todoUi.showDone` resets on every `openTodoSheet` (incl. chat switch), which
  then calls `scrollToNextStep()`. Folded rows aren't rendered, so **drag maps rows by
  `data-i`, never by position**.

### Decisions and Heads-up (v98)

A place for **decisions** only the user can make, and for things they should **know**,
beside the steps they run. Design: one pane (Decisions above Steps, Heads-up below), the
name "Heads-up", open decisions in the Inbox, no automatic write to the brief.

- **Same file, same scope.** `## Decisions` is written above `## Steps`, `## Heads-up` below,
  **only when they have entries**, so older files serialise byte-identically (checked against
  all 10 real files with the v97 serialiser). The entry format is the step's: a checkbox line
  with trailing `<!-- decision … -->` / `<!-- note … -->` metadata and an indented body.
  `[x]` = decided / acknowledged. Ids share one space across the three sections (`assignIds`).
- **A decision's body** is context, `Blocks: …`, options as `N. **Label** (recommended) — description`,
  then `Decided: …` and `Note: …`. `splitDecision` / `joinDecision` (pure). Lines it can't read
  stay in `context`, so a hand edit in any editor loses nothing; context lines that **would** read
  as an option or field get a Markdown escape on write (`guardContext`), so Claude can't forge
  an answer through context. Metadata: `from=<chat>` (who raised it), `unheard=1`.
- **`unheard`**: set by the user's answer, cleared by `{ heard: true }`. The client's `[Steps: …]`
  line carries every decided+unheard answer (`Decided: "Q" → "A"`), then `markDecisionsHeard`
  posts `heard` **after `/api/chat` succeeds**. It's on the server, not per device, because the
  usual path is: answer in the Inbox on one device, reply later in the chat on another — a
  per-device `stepsSent`-style map would never tell Claude. A failed send leaves them unheard.
- **The user's actions are per item** (`POST /api/lists/:lid/{decisions|notes}/:id` →
  `decideAction` / `noteAction` → `mutateSection`), not whole-list PUTs, so they can't 409
  against Claude's edits. They do move the file's version, so `listAction` (client) waits for
  the chat's `todoChain`, then reloads the chat's todos; other loaded chats on that list drop
  their copy.
- **Claude's tools** are on the same `steps` server (so the `mcp__steps__*` allowlist already
  covers them): `decide_add` (2–4 options, at most one recommended, sorted first; `from` = the
  calling chat), `decide_update`, `decide_withdraw` (refused once decided: "only the user can
  reopen one"), `note_add` (kind enforced), `note_retract`. `read` and every write return
  `formatAll` — all three lists.
- **The prompt needs concrete triggers.** First wording ("a choice only the user can make…") got
  zero unprompted use from Haiku or Sonnet on a test that called for both. Rewritten like the
  Steps rule — "Whenever … you would otherwise lay out options and ask him to pick" / "Whenever
  you flag something … also add it". Verified live 2026-10-06 on the same prompt: **Sonnet and
  Opus** raised the decision and the heads-up unprompted (Opus also read Steps first and added
  the browser check as a step); **Haiku still wrote them as prose** (works when asked).
- **Inbox**: `openDecisions(meta)` — every list's open decisions, from the same mtime/size
  cache as the counts (`summaryOf`); project lists only while a live chat uses them, own lists
  unless that chat is archived. Cards are the pane's `decisionCardHtml` (no kicker; the Inbox
  card says "Decision"); Open chat goes to `from`, else the project's most recent chat.
  `scheduleTodoRefresh` also schedules the Inbox, so a decision Claude adds appears there at once.
- **Counts**: `listSummaries` replaces the old per-file count (`openTodoCounts` derives from it).
  Rows get `openDecisions` and `newNotes`; chat-list badges still count steps only; the header
  badge (`updateTodoBadge`) adds open decisions and unseen heads-up (`waitingExtras`).
- **Pane**: open decisions as question cards (same classes as `questionHtml`), decided ones in a
  "N decided" fold with Reopen and, while unheard, **Tell Claude now** (sends
  `Decided: Q → A.` as a visible message; mid-turn it goes into the message box instead).
  Heads-up: unseen rows with a kind tag and Got it; seen ones fold. Own-words drafts live in
  `todoUi.decOwn` and the list isn't redrawn while its textarea has focus.
  `scrollToNextStep` stops at Decisions when one is open.
- **Merge** (`moveSteps` in `lib/projects.js`) appends all three sections (`appendLists`).
- **Limit:** with a long Steps list, Heads-up sits below it; the header badge and the
  section's "N new" are the cue.
- Verified 2026-10-06 on an isolated copy: unit (`test-todos` 21, `test-steps` 18); API
  (answer, reopen, heard, ack, 404s, 403 unauthenticated); headless 120 checks at 390/1180,
  light/dark, 0 page errors (pane order and folds, Inbox answer, own words, reopen, Got it,
  status line, heard only after a successful send); live runs above, plus a live
  `decide_update` on a decided item refused with the new wording, and a second project chat
  reading the shared lists. Not tested: WebKit/iOS.

### Project page host, type filter, resizable columns (v100)

The project page's Steps are the chat's pane (fold, Decisions, Heads-up, editable);
Heads-up got buried under long step lists; both side columns resize.

- **One pane, two hosts.** `stepsHost()` is the project's list while the project page is
  open (`onProjectPage()`: `proj.open`, page shown, `data-mode="project"`), else `active()`.
  The project host (`projectHost(id)`, cached in `proj.hosts`) is a chat-shaped object —
  `{ key, projectHost, sessionId, todos, todoVersion, todoChain }` — read and written
  through the project's **newest** member chat, so `loadTodos` / `saveTodos` / `listAction`
  work unchanged. Every Steps / Decisions / Heads-up path reads `stepsHost()`; Activity,
  Plan, the `[Steps: …]` line and Tell Claude now stay on `active()` (chat-only; ↗ and Tell
  are hidden on the project host).
- **Switching** is `syncInspectorHost()`, called by `openProjectPage`, `closeProjectPage` and
  `openAgentPage`: sets `#todoSheet[data-host]`, `body.pp-insp`, the visible tabs
  (`HOST_PANES`: chat = Steps/Activity/Plan, project = Steps/Project) and restores each
  side's last pane (`inspector.chatPane` / `projPane`).
- **Stale copies**: after a save or a list action, `dropStaleCopies(lid, except)` re-reads
  the active chat / shown host and marks every other loaded copy of that list stale — the
  chat and the project page can hold the same file, and a stale version 409s.
- **Stale, never null (v101)**: an outdated copy gets `todosStale = true` and keeps its
  items on screen; `needsTodos(c)` (`!todos || todosStale`) is what triggers the re-read,
  and `setTodos` clears the flag. Nulling it (v76–v100) emptied the whole pane whenever
  the re-read failed too — a network blip after "Got it" looked like lost data. Only set
  `todos = null` when the copy belongs to a **different** list (host re-pointed).
- **`send()` clears the box before any await (v101).** Its Steps read used to come first;
  on a hung connection each tap on Send started another send, all delivered on reconnect.
  `c.sending` allows one at a time, and the read is capped at 2.5 s.
- **Host chat changes** (a newer part, or the last chat leaves): `projectHost` resets
  `todos`; `noteTodoCounts` notices the changed `sessionId` and calls `paintProjectSteps()`,
  which re-reads (`reloadHost`, de-duplicated by `h.loading`) or shows the no-chats state.
  A project with no chats has no list (`listIdFor`), so the add box is hidden there.
- **Layout.** ≥1024px with the inspector shown, `.proj-page` stops at `--insp-w` and the
  inspector is raised to z-index 7 (`body.pp-insp`) — **a hub left open under the project
  page otherwise covers it** (found headless). The old aside's details render into the
  Project pane (`projectDetailsHtml`, `#ipProject`); the aside itself shows only when the
  inspector is hidden (wide) or below the page (narrow), as a summary (`#ppSteps`).
  Narrow screens also get `#ppInspBtn` in the page header with the chat header's badge.
- **Filter + sections.** `#sfBar` chips All / Decisions / Heads-up / Steps; count = needs
  you (open, unseen, not done), badge filled when any are new (`changed` on decisions and
  steps, not `seen` on heads-up — server marks, so devices agree). Order in All is
  **Decisions → Heads-up → Steps**; empty Decisions/Heads-up sections hide in All, show a
  "nothing here" line when filtered. Section headers fold in All only. Both in
  `localStorage` `aaa.stepsView` (per device), declared beside `todoUi` so boot
  can't hit the TDZ. `scrollToNextStep`: open decision → new heads-up → next step, only
  what's on screen.
- **Resizing.** `--list-w` / `--insp-w` (defaults 300 / 360) replace the hard-coded widths
  (drawer, `.app`, `.todo-sheet`, `.proj-page`, `.hub`). Handles `#listResize` /
  `#inspResize` are `position: fixed` children of the drawer / inspector, so a layer that
  covers the column covers its handle too; they sit mostly inside their column (the page
  beside can be on a higher layer). Drag is relative to the grab point; double-tap or Home
  resets; arrows step 16px. `colLayout()` clamps jointly: limits 220–480 / 300–640, and if
  the chat column would drop under 420px the inspector gives way, then the list — **never
  below its default**, so windows that fitted 300/360 before (1024px) are unchanged.
  Wanted widths persist in `PANELS_KEY` (per device, like the hidden state).
- **Column-width content**: container queries (`insp`, `list`). Inspector ≥480px: decision
  options two-up; <300px: "Decisions" shortens to "Decide".
- Verified headless (fixture reset per run):
  197 checks across 1440/1180/1024 desktop, 390/820 touch, light and dark; tool suites pass;
  read-only production smoke clean. WebKit/iPad not tested here.

## Chat task lists (v57)

A checklist per chat that **belongs to the human**, for steering Claude. It is not Claude's
own task tracking: that is read from the transcript and shown beside it, read-only, as
"Claude's plan". Code: `lib/todos.js` (server), the "chat task lists" section of
`public/app.js`, pure helpers in `public/todos.js`. The internal name is **todos** because
`/api/tasks` and `lib/tasks.js` already mean the live background-sessions panel.

### File format

One Markdown file per chat:

```markdown
---
session: 3f1c2a9e-5b7d-4e21-9c0a-2d6b8e4f1a73
chat: To Do Lists For Chats
updated: 2026-10-01T16:40:00+10:00
---
# Tasks — To Do Lists For Chats

## My tasks
- [ ] Get Claude to draft the file format section
  a note typed in another editor
- [x] Decide where task files live

## Claude's plan
<!-- Managed by the app from Claude's own task list. Edits here are overwritten. -->
- [x] Server: todos module and routes
- [ ] Client: task sheet *(in progress)*
```

| Part | Owner | Rules |
|---|---|---|
| Frontmatter, `# Tasks — …` | App | Regenerated on every write. `chat:` follows renames |
| `## My tasks` | Human | Lines matching `^(\s*)[-*+] \[( \|x\|X)\] (.+)$` are tasks; indent (2 spaces or a tab per level) is `depth` |
| Other lines in My tasks | Human | Kept verbatim; they travel with the task above them on reorder; a deleted task's notes go to the end, never lost. Not shown in the app |
| `## Claude's plan` | App | Rewritten from the transcript on every write; hand edits are discarded |
| Text before the first `##`, other `##` sections | Human | Kept as-is |

A file with no `## My tasks` heading (bare checkboxes typed by hand) is read as if its
body were My tasks. CRLF is normalised. `node tools/test-todos.js` covers all of this.

### Where the file lives

- **Default: `AAA_TODOS_DIR`** (`data/chat-tasks/<session-id>.md`), outside the workspace,
  so ephemeral to-dos don't clutter it.
- **Per chat, "Save tasks to…"** moves it into a workspace folder as
  `<AAA_GENERATED_PREFIX>chat-tasks--<chat-slug>.md` (`-1`, `-2` if taken), validated by
  `resolveInWorkspace()`, so hidden folders and escapes are refused. The workspace-relative path is
  `todoFile` in the chat's sidecar entry, so it syncs across devices. The filename is set
  once and does not follow renames, so links to it stay valid.
- **"Move back to app storage"** removes the workspace copy. That explicit action is the only
  thing that ever deletes one.
- **A workspace file renamed or moved elsewhere** shows as `location.missing`; the sheet offers
  "Recreate here" or "Choose folder". Nothing silently recreates it — `refreshClaudePlan`
  skips a missing workspace file.

### Saving without losing edits

Every read returns `version` (mtime and size). A `PUT` must quote it; a mismatch is **409**
and the client reloads, so an edit made elsewhere meanwhile is never overwritten. Writes
are atomic (temp file plus rename) and serialised per file. A rewrite that would change only
`updated:` is skipped, so a workspace file isn't touched every turn.

The client saves optimistically and chains saves per chat. A key (a task's entry index at
read time, used to keep notes with their task) goes stale when an edit is queued behind
another save, so `remapKeys()` re-points it at the fresher read by text.

### Claude's plan

`deriveClaudePlan()` rebuilds Claude's list from the main thread of the transcript,
verified 2026-10-01 against real transcripts:

- `TaskCreate` input `{subject, description, activeForm}`; the id comes from the paired
  result's `toolUseResult.task.id` (text "Task #1 created successfully" as a fallback).
- `TaskUpdate` input `{taskId, status, …}`; `deleted` removes the task.
- The latest `ExitPlanMode` `input.plan` is shown collapsed under the list (UI only, not in
  the file).
- `TodoWrite` didn't appear in any transcript checked and isn't read. A transcript can mention
  `TaskCreate` in a `deferred_tools_record` attachment without using it — that is not a task.

It is written to the file by `refreshClaudePlan()` at the end of every turn (`finishTurn`)
and on any task-file write — but only when a file exists or Claude has tasks, so chats that
never used either get no file. The client refetches while the sheet is open, about 1 s after
it sees a `TaskCreate`/`TaskUpdate` call.

### Steering

- **↗ on a task** puts its text in the composer. It is never sent on its own.
- **"Attach to next message"** appends the open list as plain text:
  `My open tasks for this chat (my goals, for steering — track your own work separately):`
  then one `- ` line per task. Plain text rather than a file path, so Claude sees exactly
  what the bubble (`📋 N tasks attached`) says, wherever the file lives. It resets after
  each send.

### Copy, move, migrate

`POST /api/todos/transfer` matches tasks **by text**, not position, so a concurrent edit
can't redirect it. It writes the target first, then the source: a failure can duplicate a
task but never lose one. A task already open in the target isn't added twice, so a retried
migrate is harmless. Claude's plan is never transferred.

"A new chat" as the target (and **Migrate**, which is that with every open task, moved)
holds the tasks on the new conversation as `pendingTodos` and attaches them to its first
message. They are written, and for a move removed from the source, only in `rekey()`, when
the new chat has a session id. Abandoning the new chat loses nothing.

### Counts

`listSessions()` adds `openTodos` (open human tasks only; Claude's plan doesn't count) from
one directory read plus a stat per file, parsing only files whose mtime or size moved. The
client shows it as a pill on tabs and drawer rows, a badge on the header button, and an
"Open tasks" drawer filter. Every write bumps `metaRev`, so other devices refresh.

## Conversation isolation

**Everything belonging to a chat lives on that chat's object** in the `convs` map:
messages, draft, attachments, `runId`, `lastSeq`, `streaming`, and its own EventSource.
`activeKey` selects which one renders. Nothing about a conversation may be hoisted to
module scope — that is the whole design.

The original client held a single global conversation, which produced two bugs that looked
unrelated but were one defect:

- a background run appended assistant messages into whatever transcript was on screen,
  because `addMessage` wrote straight to the live DOM;
- its `result`/`session` events overwrote the global `sessionId`, so the *next* message was
  silently sent to the wrong session.

Rules that keep it fixed:

- `paintAt`/`paintSoon` no-op unless the conversation is the active one. Background
  conversations mutate data only; their DOM is built when you switch to them.
- Messages hold no `.node`. Nodes live in a `nodes[]` array rebuilt per render for the
  active conversation only.
- `send()` reads `c.sessionId`, never a global.
- `openSession()` switches to an already-open conversation rather than refetching —
  refetching would discard an in-flight response and the draft.
- `rekey()` moves a `new-N` conversation to its real session id once Claude reports it,
  preserving all state.

Drafts are per conversation, restored on switch and persisted to localStorage on
`pagehide`.

Each background chat holds an open SSE connection. Browsers cap concurrent connections per
origin (~6 on HTTP/1.1), so a handful of parallel chats is fine but dozens would stall.
Add a cap if that ever bites.

## Autocomplete

`complete.js` drives `/` and `@` in the composer. `/` triggers only at the very start of
the input, matching the terminal.

Command names come from a **static catalogue** in `commands.js`, taken from the Claude Code
commands reference, merged with anything discovered from a run's `system/init` event so
personal and project skills appear too. It was cache-only at first, which meant an empty
menu until the first message of a fresh install — static is right here because the list
only changes when Claude Code ships a release.

Slash commands **do** execute under `claude -p` — verified: an invalid one returns
`Unknown command:` rather than a conversational reply. Commands that act on interactive
session state (`/clear`, `/model`, `/resume`…) are filtered via `NOT_APPLICABLE`: `-p`
accepts them but there is no session for them to act on, so offering them would be a menu
of dead ends. Model switching lives in Settings instead.

`@` completion is backed by `/api/files`; selecting a directory keeps the menu open so a
path can be walked down. Selection uses `pointerdown`, not `click`, because click fires
after blur on touch and would drop the choice.

**Enter belongs to the menu while it is engaged.** Before v64, `app.js` registered its
Enter-to-send keydown before `initAutocomplete` ran, and neither listener stopped the other,
so Enter on a suggestion sent the half-typed `@ac` and then tried to insert the pick. Two
guards, deliberately redundant:
- `complete.js` listens in the **capture** phase and `preventDefault`s, and the composer
  skips a `defaultPrevented` Enter.
- The composer also checks `autocomplete.isActive()`, which is true from the moment a lookup
  starts, not only once the menu paints. An Enter during the `/api/files` round trip is held.
  This guard also covers browsers that don't fire capture listeners first on the target itself.

Escape, or a token with no matches, closes the menu, and Enter sends again.

## Agents view

**v72: health cards and an agent page.** The drawer lists one `.ag-card` per agent — name,
health chip, "Last ran · next run", and the last run's last line — problems first. Tapping
opens the agent page on the project page's layer (`#projPage[data-mode="agent"]`): health
banner, recent runs titled by **when they ran** (every run opens with the same prompt
heading, so v71's titles all read "# Reporter — Core Prompt…"), schedule rows, activity
counts and prompt files (SVG icon; the 📄 emoji was a missing glyph, like 📁 in v70).

Health is computed **on the server** (`agentHealth` in `lib/agents.js`), because systemd
schedules run in the server's local time and the phone's may differ:
- **Moved** — all units disabled and the agents file gives `elsewhere` (the agent now runs on
  another host)
- **Paused** — all units disabled, no `elsewhere`
- **No runs yet** — enabled, never ran here
- **Overdue** — enabled and the last run is older than the tightest enabled schedule's
  longest gap × 1.5 + 2 h (`longestGapMs` in `public/schedule.js`)
- **Healthy** — otherwise. An unreadable schedule is never called late.

There is **no "failed" state**: transcripts never record a run's exit result, and the server
can't reach the user systemd bus (below). `/api/agents` adds `health`, `lastRun`, `nextRun`,
`runsTotal`, `runsWeek`, `elsewhere`, and `next` per unit. Tests: `tools/test-agents.js`.

**Client before server.** The client ships the moment files are copied; the server only after
a restart. `withHealth()` fills agents from a pre-v72 server (no `health`) from the chat list
and labels them "Restart needed", so the view never breaks in that window — the same reason
the Projects view falls back to Chats on a `404` (v70).

Before v72 each agent was a collapsible `.agent-card` with schedule rows, monospace prompt
chips and up to 8 runs inside; that is gone.

`public/schedule.js` turns a systemd `OnCalendar=` string into a sentence — "Monday, 8 AM",
"Hourly, 7 AM – 9 PM, daily". It is **not** a general OnCalendar parser: it covers the
shapes these agents actually use (plain time, hour range, optional weekday or weekday
range) and falls back to the raw string for anything it doesn't recognise, rather than
mangling it. Two bugs only surfaced by testing against constructed cases beyond the
then-current schedules: a non-zero minute rendered as `"9 AM:30"` (minute placement was
wrong relative to AM/PM), and an unparseable time produced a garbled partial string instead
of the safe raw fallback the code claimed to have. Re-test `friendlySchedule()` by hand
after touching it — there's no test framework, so this is the check:

```bash
node --input-type=module -e '
import { friendlySchedule } from "./public/schedule.js";
for (const c of ["*-*-* 07..21:00:00", "Mon *-*-* 08:00:00", "*-*-* 09:30:00"])
  console.log(c, "->", friendlySchedule(c));
'
```

`unitLabel()` derives a row label from the last hyphen-segment of the unit name
(`reporter-daily` → "Daily"). This is why unit names matter: an agent added to the
`AAA_AGENTS_FILE` registry should end each unit name in a word that reads well standing alone.

## Run status signals

One derived state, `runStatus()`, drives the header tint, the blur and the alert, so they
cannot disagree with each other or with the send button. Three states: `working`, `waiting`,
`idle`.

**`waiting` outranks `working`.** A turn with an unanswered permission prompt is still
running, but nothing moves until the user acts — and that is the fact worth signalling.

**The alert fires on the EDGE into a resting state, not on every repaint.** `c.lastStatus`
holds the previous value; "Done" fires only on `working → idle`, "Action required" only on
entry to `waiting`. Without the edge check it would reappear on every streamed token, and
opening any finished chat would flash "Done". Verified across three sequences, including that
an idle chat produces no alert at all.

`applyStatus()` must be called wherever a prompt **arrives** or is **answered** — those
transitions do not otherwise repaint, so the header and alert would lag until some unrelated
event fired.

Preferences are **client-side**, unlike push preferences: these only change what this screen
looks like, so there is no second device whose behaviour they would silently govern.

Three deliberate constraints:

- **Colour is never the only signal.** The thinking indicator and the send button's shape
  already carry the state; the tint is an addition.
- **The blur does not disable pointer events.** Scrolling back through history during a turn
  is reasonable; only reading the incoming reply is suppressed.
- **An alert needing action does not auto-dismiss**, and the whole overlay is tappable — a
  full-screen card closable only by a small button is a trap on a phone.

The waiting pulse is disabled under `prefers-reduced-motion`.

## Stuck chats, and recovering from a dead stream

**The transcript on disk is always the truth; the stream is only an optimisation.**

A finished run's event buffer is discarded after `RUN_TTL_MS`. A phone asleep when the turn
completed reconnects to `/api/chat/stream?id=…` and gets a **404**, which EventSource treats
as fatal — it does not retry. `refreshSessions()` only refreshes the sidebar, so nothing
redrew the transcript: Claude's reply sat on disk while the chat stayed frozen on the user's
own last message. The only escape was a full app reload, which is why loading the app in a
browser appeared to "fix" it.

`resyncConversation()` re-reads the session and redraws. It runs on three triggers, and all
three are needed:

1. A stream closing while `c.streaming` was still true (the 404 case).
2. A reconnect that has not recovered within `RECONNECT_GIVE_UP_MS` (15s) — EventSource can
   sit in `CONNECTING` indefinitely, which shows "Reconnecting…" forever.
3. `visibilitychange` back to visible with a turn still marked in flight — iOS tears down the
   EventSource when it suspends a backgrounded PWA, and returning to the app is exactly when
   a frozen chat would be noticed.

`RUN_TTL_MS` was also raised from 15 to 60 minutes so the common case never reaches the
fallback at all and the reply simply streams in on wake.

## Rendering a long chat

Switching to a long chat took close to a minute. **The fetch was never the problem**: the
server returns a 17 MB transcript as 1,654 messages in 0.15s. The cost is client-side —
every message runs the markdown renderer and builds DOM.

`renderActive()` draws only the last `RENDER_WINDOW` (60) messages, with a "Show N earlier
messages" control that grows the window upward and restores the scroll offset so the reading
position does not jump.

**`nodes` is indexed by message index and sparse at the front.** `paintAt()` and the click
handlers address messages by that index, so `appendMessage` must assign `nodes[i]` rather
than `push` — pushing onto a sparse array lands at the wrong index and repaints the wrong
message.

## Context size

**`modelUsage` is cumulative for the session, not the context size.** Its
`cacheReadInputTokens` adds up every cache read of every turn, so a long chat reported far
more than the window — measured on a 1,847-turn session: **749,130,642 cumulative against a
real context of 589,147, a factor of 1,271**. That is what produced "38M / 1M" in the header.

The context size is the **last assistant message's usage** — one `assistant` message per API
request. Two sources, one definition, and they must agree:

- Live: `c.lastMsgUsage`, captured in `handleClaude`'s `assistant` branch **before** its early
  returns (the final message of a turn is usually text-only and would otherwise be skipped).
  `modelUsage` is still correct for reading the *window*, a property of the model.
- At open: the last `assistant` record in the transcript.

**`result.usage` is NOT per-message.** v34 used it, asserting it was the last message's usage
without testing that — and it is cumulative across every API request in the turn. Measured:
two requests of 28,657 and 46,458 gave `result.usage` = 75,115, their exact sum. A short turn
hides this; a tool-heavy one does not. This project's chat, at ~16 requests of ~600k each,
displayed **9.8M / 978%**. Verified after the fix: live 27,523 and reopen 27,523, against
`result.usage` 92,507 for the same turn.

Two wrong sources have now been tried: `modelUsage` (cumulative per session), then
`result.usage` (cumulative per turn), each looking right on short test turns. **Verify any
change here against a tool-heavy turn, and check that the live and reopened figures match.**
- At open: the last `assistant` record's `message.usage` in the transcript, via
  `resolveContext()`. Without this the figure only appeared after sending a message — so
  the warning was absent exactly when deciding whether to continue.

Windows are model-dependent (`windowFor`): 200k for Haiku, 1M otherwise. Getting this wrong
is not cosmetic — a Haiku chat at 150k is at 75%, not 15%.

Thresholds: muted below 60%, amber to 80%, red above, where a banner offers the handover.

## Copying to the clipboard

Copy worked on iPad but not iPhone. Not reproducible from the server, so all three plausible
causes were addressed rather than one guessed at:

1. **Hit target.** The chip is ~40x22, under Apple's 44px minimum, and it sits over a
   horizontally scrollable `pre`. A near-miss landed on the `pre` and scrolled it instead of
   firing a click — the best explanation for a difference between devices. A
   `.code-copy::after` with negative `inset` enlarges the touch area; appearance is
   unchanged. `touch-action: manipulation` plus `user-select: none` stop a tap becoming a
   zoom, selection or scroll.
2. **Gesture lifetime.** Safari ties clipboard access to a live user gesture. Copy now has
   its **own non-async listener** in the capture phase, so `writeText` runs in the same
   synchronous turn as the tap — the shared transcript handler is `async` and awaits in other
   branches.
3. **Outright refusal.** `copyToClipboard()` falls back to a `document.execCommand('copy')`
   on a hidden textarea when the async API rejects. Deprecated and synchronous, which is
   exactly why it still works where the modern one does not. `copyText()` (Settings) shares
   the same path.

Verified across four cases: resolves → no fallback; rejects → fallback, correct text; no API
→ fallback; empty string → false, no DOM touched.

**Testing note:** `navigator` is a getter-only global in Node 24, so `global.navigator = …`
silently does nothing and every case takes the no-API branch. Inject it as a `new Function`
parameter instead. A first run of this test "passed" while measuring nothing.

## The two-tap send button

Tapping send used to only dismiss the keyboard, needing a second tap. The textarea blurs,
which drops `kb-open`, which grows `.composer` bottom padding by the safe-area inset (~34px
with a home indicator) — moving the button out from under the finger between touchstart and
click, so the click never landed on it.

Two guards, both needed:

1. `pointerdown`/`mousedown` `preventDefault()` on the composer buttons, which stops the
   focus change while still dispatching `click`.
2. Removing `kb-open` is deferred 200ms, so a blur that slips through cannot reflow the
   layout under an in-flight tap.

Any new control inside `.composer` needs guard 1, or it inherits the bug.

## Handover

`POST /api/chat/handover` runs a summarising turn **inside the existing session** — only it
holds the context worth carrying — under `permissionMode: 'plan'` so summarising cannot edit
anything. The result lands in a new chat's composer **unsent**.

That last part is deliberate. A handover that quietly omits a decision is worse than none,
and it cannot be spotted after the fact, so it gets read before it is committed. The prompt
asks for reasoning, not just state: a handover listing what was done but not why invites the
next session to undo decisions made for good reasons.

`collectRun()` uses its own EventSource rather than the conversation's, because this turn's
output belongs in the composer, not the transcript on screen.

Since v70 "Continue in a new chat" opens the Continue sheet first (§ Projects), which
chooses what carries over; the handover itself is unchanged.

**Save to workspace** writes the same handover to
`<AAA_UPLOAD_DIR>/<AAA_GENERATED_PREFIX>handover--<slug>--<date>.md`. The optional prefix
(e.g. `gen--`) marks AI-written files at a glance, and landing in the upload directory
gives a review checkpoint before anything is filed permanently. The write path is checked
against the upload directory before writing.

The banner **auto-appears** above 80%, but can be **summoned by tapping the context figure at
any level** — it also carries "Save to workspace", which is useful long before a chat is nearly
full. Gating the whole banner on 80% made that button unreachable in normal use, which was a
design error, not a missing feature.

`c.ctxOpen` is tri-state: `undefined` defers to the threshold, `true` forces open, `false`
keeps it shut. A dismissal re-arms if the figure climbs another 5 points. Tapping toggles.

The header figure is underlined whenever a context figure exists, so the affordance is
visible before it is needed. It is a 10.5px line with no natural box: it gets real padding
plus a `::after` that extends the touch area **downward and sideways only** — extending
upward would steal taps from the chat title, which opens rename.

## Push notifications

iOS 16.4+, installed to the Home Screen, over HTTPS with a certificate the phone trusts.
Verified against Apple before building: `web.push.apple.com` reachable from the server, and
Node has every primitive
(P-256, HKDF, AES-128-GCM, ES256). Encryption itself uses `web-push` rather than hand-rolled
crypto — this is the wrong place to be clever.

Two Apple rules drive the design:

- **No silent push.** Every message must display. Suppression therefore happens
  **server-side**: `notifyIfUnwatched()` skips the send when `run.subscribers.size > 0`,
  because a live SSE subscriber means the app is open and streaming. iOS tears down the
  EventSource when it backgrounds the PWA, so an empty subscriber set is a good proxy for
  "not looking at it".
- **One shot at permission.** A denial can only be undone by removing and re-adding the
  PWA, so the client asks from a real tap and never on load. `Notification.requestPermission()`
  must stay inside the tap handler.

Order matters in `endTurn` and the fatal path: **notify before `run.finish()`**, which
clears `subscribers` — notifying after would see an empty set and fire every time.

VAPID keys live in `data/vapid-keys.json` (mode 0600) and **must persist**: regenerating
silently invalidates every subscription with no visible error. The public key is served from
`/api/push/key` rather than baked into the bundle, so a regenerated key cannot be pinned in
the service worker cache.

Dead subscriptions are dropped on 404/410, plus Apple's 400 `BadWebPushToken` — matched on
the body, not the bare 400, so a payload bug of ours cannot delete every working
subscription. Verified: two bogus subscriptions → `{"sent":0,"dropped":2}`, store emptied.

Triggers: turn complete (with the reply's opening line), permission prompt, question, and
failure. Agent runs are deliberately **not** wired — they run under systemd outside the app
and would need their own producer.

### Preferences

Stored **server-side** in `data/push-prefs.json`, not in the client. The server decides
whether to send, so a client-side mute would let the push go out and still display — iOS
shows every delivered message.

Per-type toggles, a mute (1/4/8 hours or indefinite), and quiet hours in the server's local
time. An indefinite mute is stored as `Number.MAX_SAFE_INTEGER`, because `Infinity` does not
survive `JSON.stringify` and would silently come back as `null`.

`inWindow()` is exported so the midnight wrap can be tested without stubbing the clock. A
window with `start > end` (22:00–07:00) is the common case and the one a naive
`mins >= start && mins < end` gets wrong for every minute of the night. Eleven cases pass,
including both boundaries, a zero-length window and malformed input.

`sendPush({ type })` gates on the preference; `type: null` bypasses it deliberately so the
Settings **Send test** button still works while muted.

### Content

Notifications are **titled with the chat name**, via `sessionTitle()` — "Claude replied"
says nothing when three conversations are open, and on a lock screen the title is often all
that gets read. `sessionTitle()` reads the sidecar and the existing summary cache only, never
reparsing a transcript: blocking a turn on a large parse is a poor trade for a line of text.

A `prefix` marks the kind ("Question — ", "Approve — ", "Failed — ") without spending the
title on it. Permission bodies name the tool *and* its argument; "Allow Bash?" is not enough
to decide on.

### Stale devices

Reinstalling the PWA issues a new push token, and **Apple keeps accepting pushes to the old
one** — seven entries for two devices built up between 20 and 28 September, none of them
ever rejected. So the automatic drop alone does nothing for reinstalls.

Subscriptions are therefore **keyed by device** (`device.key`):

- Under `tailscale`, the key is the tailnet IP (`lib/auth/tailnet.js`). Tailscale Serve sets
  `X-Forwarded-For` to the client's tailnet IP — verified 2026-09-28 against a scratch
  listener behind `tailscale serve`. The IP belongs to the device, not the install, so it
  survives a reinstall. The name comes from `tailscale whois --json` (no sudo needed),
  cached per process on success. Only 100.64.0.0/10 and `fd7a:115c:a1e0::/48` are
  accepted; trusting the header at all depends on the loopback bind.
- Under other providers, the key is `client:<uuid>`, a random ID the PWA keeps in
  localStorage (`aaa.deviceId`). It does **not** survive a reinstall — a reinstalled phone
  appears as a second device until "This device only" or an Apple rejection.
- `addSubscription(sub, device)` removes any other entry with the same `device.key`. A
  request with no device gives `device: null`, which falls back to endpoint-only and
  replaces nothing — a forged value can never delete another device's entry.
- The client **re-registers once per launch** (`reRegisterOnce`), so the old token goes the
  first time the reinstalled app opens, not only when notifications are re-enabled.
  `addedAt` is kept across re-registrations; `seenAt` is updated.
- A device that leaves and rejoins the tailnet gets a new IP; its old entry remains until
  "This device only" or an Apple rejection.

The VAPID contact (`sub` claim) is `AAA_PUSH_CONTACT`, falling back to `AAA_ALLOWED_USER`
when that is an email. Push services reject a missing or placeholder contact, so without
one `/api/push/key` returns `503` naming the setting.

Still in place:

- **This device only** (`keepOnly`) — removes every other device, including live ones.
- Automatic drop of 404/410/`BadWebPushToken` inside `sendPush`.
- **No probe-every-device prune.** It was written and removed: iOS displays every push it
  delivers, so probing for dead tokens would visibly buzz the live ones.

`sendPush` logs one line per send (`push: <tag> sent=n/m dropped=k failures=[name=status
reason]`), so whether Apple ever rejects a stale token can be read from the journal.

## Reading typography

The typeface is a **per-theme token** rather than one signature font: `--font-prose` for
Claude's replies and `--font-ui` for the interface, swapped on `<html data-font>`.

Scope was deliberately **typography only**: the app keeps its own palette and chrome. Only
the text treatment moved.

`--font-body` is swapped via `<html data-font>`, set from `localStorage` **before first
paint** at the top of `app.js`. Applying it later repaints the whole transcript in a
different face.

Fonts are **self-hosted** in `public/fonts/` (variable, latin subset, 24-48 KB each) rather
than loaded from a font CDN — a private deployment should not make a third-party request
from the phone. They are OFL; each licence ships in `public/fonts/`, with provenance in
`public/fonts/README.md`. **IBM Plex reserves the name "Plex"**, so `plex.woff2` is IBM's own
unmodified Latin-1 file — never subset or re-encode it. The
service worker caches them as shell assets, since a miss means a visible reflow.
`server.js` needs the `.woff2` → `font/woff2` mapping; without it they serve as
`application/octet-stream`.

### What changed in the prose

| | Before | After |
|---|---|---|
| Transcript | 15.5px / 1.5 | 16.5px / 1.62 |
| `h2` | 1.15em, inherited weight | 1.34em, 700, −0.011em tracking |
| Heading space | `1em` above | `1.5em` above, `.45em` below |
| List items | `.18em` apart | `.3em` apart |

Headings gained space **above** and lost it below, because a heading belongs to what follows
it.

`--code-ink` gives inline code its own voice instead of body text in a grey box. It is
checked against `--surface-2`, not the bubble: **7.42:1** dark, **5.30:1** light. Inline code
must keep its `--surface-2` background — against the accent bubble the same colour is
1.53:1, which is the contrast trap documented under "Code blocks in user bubbles".

## Referencing a folder with @

`@` mentions are **not expanded** anywhere — the path goes into the message as literal text
and Claude reads it with its own tools. A folder therefore needs no special handling beyond
getting the path into the composer.

Tapping a folder row navigates into it, which is what a file picker should do, so there was
no way to select the folder itself. Once inside a folder and before a name is typed, the
first entry is **Use this folder**, inserting the path with no trailing slash. It disappears
as soon as a prefix is typed, keeping the list focused on files.

The alternative — a secondary tap target on every folder row — was rejected as a poor
pattern at phone hit-target sizes.

Not offered at the workspace root: `@` with the whole workspace is not a useful reference.

## Per-conversation settings

Model, effort and permission mode belong to the **conversation**, not the device. They used
to live only in `state` (backed by `localStorage`), so the same chat opened on a second
device showed that device's last choices — and only corrected after a message, when
`finishRun` read the real model back from the result.

Source of truth, highest first:

| Setting | Primary | Fallback |
|---|---|---|
| Model | last `assistant.message.model` in the transcript | app sidecar → default |
| Effort | last `assistant.effort` | app sidecar → default |
| Permission mode | last `permission-mode` record | app sidecar → default |

Every `assistant` record carries `message.model` and a top-level `effort`, so both are
observed fact. `permission-mode` records are written **only when the mode changes**, so
absence means "never changed" rather than "unknown".

The sidecar covers what the transcript cannot: a chat the app launched that has no turns
yet. `persistSessionSettings()` writes it as soon as the session id is known. Measured: a
Haiku chat started with `effort: low` resolved as `model` from the transcript and `effort`
from the sidecar, because that run recorded no effort.

`resolveSessionSettings()` returns a `source` per field so the gap is visible rather than
guessed at.

### Explicit choices beat history

Precedence, highest first: **chosen → transcript → app → default.**

The v28 design put the transcript first, which was wrong for anything the user deliberately
picked. The transcript records *history*: this project's own working chat had an old
`permission-mode: acceptEdits` record, so a later choice of `auto` reverted on every open.
It only bit when a setting changed after the transcript last recorded it — which is exactly
the "change it and expect it to stick" case.

Flipping to launch-values-first would have broken a different case: a chat continued from
the terminal on another model would show a stale app value. So explicit choices are stored
separately, in the sidecar's `chosen` object, and only the run bar writes them. Launch values
(rewritten on every run) cannot distinguish "the user picked this" from "the app happened to
start with this".

**The field is `chosen`, never `pinned`.** `pinned` is the existing boolean for pinning a
chat to the top of the list. Reusing the name was the first draft: it would have been
overwritten to `true` two lines later, and every chat with a chosen setting would have jumped
to the top of the list. The project's own working chat is list-pinned, so this was not
hypothetical.

Only the touched setting is recorded — `chosen: { [kind]: value }` — because recording all
three would freeze a model and effort the user never changed. Choosing **Default** writes an
empty value, which unpins that setting back to derived. A choice made before the first message
is held in `c.chosenPending` and flushed when the session id arrives.

### The model catalogue is discovered, not hardcoded

There is no queryable catalogue: the CLI binary is packed, `system/init` reports only the
current model, and there is no `models` subcommand. But **`/model` answers in headless mode**
with the authoritative alias list, which `lib/models.js` parses. The probe runs with
`--no-session-persistence`: a saved probe transcript is a session in the workspace's store,
and since slash commands show their output it appeared in the chat list as an empty
"Untitled chat" (one per discovery):

```
Available: sonnet, opus, haiku, fable, best, sonnet[1m], opus[1m],
           fable[1m], opusplan, default, or a full model ID
```

Cached six hours; `/api/models?refresh=1` forces a re-read after a CLI update. A cold call
takes ~4s because it starts Claude Code, so the client asks once on load and falls back to a
short built-in list until it answers.

**Exact versions come from observation, never probing** — running every alias once to learn
its id would cost a real call per model on each cold start.

#### Highest version wins, not most recent

Two resolutions of one alias are genuinely live at the same time when a long chat outlives a
CLI update. Measured here: this project's own session kept emitting `claude-opus-5` records
with the newest timestamps of anything on disk, while sessions started minutes earlier
already carried `claude-opus-5-5`. Both file-mtime order and record-timestamp order reported
the superseded version, and would have kept doing so for as long as the old chat stayed open.
An alias only ever moves forward, so `isNewerVersion()` compares version numbers instead.

`windowFor()` must honour a `[1m]` suffix: it forces the 1M window regardless of the family
default, and without it a Haiku-family `[1m]` chat is measured against 200k.

### Fable

`fable` resolves to `claude-fable-5-1` and accepts `auto` at start — verified on this account
rather than assumed. The picker's descriptions talk about capability and speed, not cost:
on a subscription cost is notional, and "Opus — most capable" stopped being true once Fable
was listed.

### Effort forces a restart

The SDK exposes `setModel` and `setPermissionMode` but **nothing for effort** — it is fixed
at construction. Because a conversation now holds one long-lived process, changing effort
tears that process down and `pendingSettings` carries the values across, so the next message
rebuilds with the new effort instead of silently reverting. Costs one respawn; the UI says
so.

### Live changes can be refused

`setPermissionMode('auto')` **throws on Haiku** — auto mode needs a model that can run the
classifier. Each setting is therefore applied independently and failures are collected into
`failed[]`; one refusal used to reject the whole request and lose an unrelated model change.
The client reports which setting did not take and re-reads from the server, so a chip never
asserts something the conversation is not using.

Construction is unaffected: Haiku with `permissionMode: auto` starts fine. Only the
mid-session change is refused.

## Fallback model

Off by default. `--fallback-model` switches model when the primary is overloaded, which
silently overrides the model chosen in the run bar — the substitution is only visible after
the turn, defeating the point of picking a model per chat.

It also made **Sonnet unselectable**: the SDK rejects a fallback naming the same model as
the main one, and the failure is fatal at startup, so choosing Sonnet could not start a
conversation at all while `FALLBACK_MODEL` was `sonnet`.

`sameModelFamily()` guards the collision if it is re-enabled. Compare *families*, not
strings: `sonnet` and `claude-sonnet-4-6` are the same model spelled two ways, and `!==`
would let that pair through. An unset main model is treated as no collision — the module
cannot know what the user's default resolves to. Verified that the SDK accepts an unset
model alongside any fallback, so that gap is not reachable in practice.

**A startup failure must call `run.finish()`**, not set `done` by hand. The client clears
its streaming state on the `done` event, and skipping it left the thinking indicator
spinning under the error banner forever.

## Plan usage banners

`rate_limit_event` carries `unifiedWindows` — the subscription allowance per window:

```
five_hour: { utilization: 0.62, resetsAt: … }
seven_day: { utilization: 0.24, resetsAt: … }
```

This is the plan-limit figure previously documented as unavailable. It is not: it arrives on
every turn.

The banner stays **quiet below 85%** — a warning shown constantly is not a warning — and the
full breakdown lives in Settings as bars, where it is looked up rather than pushed. Reset
times print as a bare time only when the reset falls today; a weekly window can be days out,
where a bare time misleads.

`showError()` takes a level (`err` / `warn` / `ok`). Everything used to render red, so
"Reconnecting…" and "Exported to …" looked like crashes, which trains the banner to be
ignored.

## Session reaping

Every open conversation holds a live `claude` child process with its own MCP connections.
Nothing closed them, so the app leaked one per conversation for the server's lifetime —
**seven live children after a day of ordinary use**, the oldest 24 hours old.

`reapSessions()` closes conversations that are not busy and have been idle past
`SESSION_IDLE_MS` (20 min), and enforces `MAX_LIVE_SESSIONS` (4) by closing the
longest-idle spare. It runs on a timer and again whenever a conversation is opened.

Reaping costs nothing but warm-cache speed: the transcript is on disk and the next message
resumes it. `busy` covers an in-flight turn, a queued turn **and** an open permission
prompt — reaping a session with a pending prompt would strand the phone on a card whose
answer goes nowhere.

The sweep interval is derived from `SESSION_IDLE_MS` rather than fixed, so a short window
set for testing actually takes effect.

## The live-sessions panel

`claude agents --json` lists every Claude session on the machine, which includes **this
app's own conversations** — they are child processes of the server. Listing them made the
agents screen show the app watching itself. `ownChildPids()` reads `/proc` for processes
whose ppid is ours and filters them out.

Two things not to reintroduce:

- **`--all` includes completed sessions.** The panel is for what is live.
- **Do not default a missing `status` to `'running'`.** The CLI omits it for sessions that
  are merely open; defaulting invented an active dot on every row.

The panel is one summary line, not a list. Machine-named rows (other Claude sessions on the
box) are not the configured agents, and seven of them buried the agent groups that the
screen exists for.

## Permission prompts and questions

`canUseTool` is the phone's prompt surface. Without it, anything the `auto`
classifier won't vouch for is denied outright — which is why the app's default mode moved
from `acceptEdits` to `auto` at the same time.

Prompts are **cards in the transcript, not modals**. The request is an ordinary buffered
event, so it replays on reconnect; a modal would reappear every time the phone woke. The
10-minute timeout exists for the same reason — the phone is often locked when a prompt
fires.

Pending prompts must be flushed on stop and on session death (`flushPending`), or the SDK
blocks forever on an answer that is never coming.

### AskUserQuestion

`AskUserQuestion` is **not** a permission decision, and rendering it as one showed the raw
tool JSON above Allow/Deny buttons — answering the wrong question entirely.
`parseQuestions()` pulls out the header, question and options so the card can show the real
choices as buttons.

**One call carries up to four questions.** Parsing only `questions[0]` (before v64) showed
one and let Claude default the rest. The `permission` event now carries `questions` (all of
them) plus `question` (the first, for the notification and older clients). A lone
single-choice question answers in one tap. Anything else uses toggles and one send button,
and the card records one line per question: `Question → pick, pick`.

**Answers go back as an ALLOW with `updatedInput.answers`** (v66): question text → choice,
with multi-select picks comma-joined. The model then gets a normal tool result: `Your
questions have been answered: "Coffee or tea?"="Tea", "Which colours do you like?"="Red,
Green". You can now continue with these answers in mind.` Verified live 2026-10-03 on SDK
0.3.258 with the installed CLI: `is_error` unset, `permission_denials` empty, and the
transcript's `tool_use_result` carries the `answers` map.

Before v66 they went through the **deny** channel, with the answer in the message, on the
mistaken belief that `canUseTool` could not shape a tool result.

- The client sends `answers` alongside `answer`. `answer` is the display text, echoed in
  `permission_decided` for the card.
- `server.js` `cleanAnswers()` drops malformed entries and caps them: at most 4 entries,
  1,000 characters each.
- `runs.js` `matchAnswers()` keeps only keys matching the questions actually asked, and
  needs **every** question answered. A partial reply returns null and falls back to the deny
  channel, so no question is left silently blank.
- For a single question, a bare `answer` from an older client is still unambiguous, so
  `matchAnswers()` maps it.

The deny channel remains for "in my own words" (`The user would rather answer in their own
words — ask in plain text.`) and for an unmatched answer. Those still appear in
`result.permission_denials`, so `finishRun` keeps filtering `AskUserQuestion` out. Without
that filter, the meta line would turn red for a denial that never happened.

## Code blocks in user bubbles

`.msg.user .body` sets `color: var(--accent-ink)` for contrast against the accent
bubble. Code does **not** sit on the accent — it sits on `--surface-2` — so inheriting
that colour produced #1a1917 on #1e1e1b in dark (1.05:1) and #ffffff on #ffffff in light
(1.00:1). Pasted code was invisible in both themes. `.body code` now sets `color` explicitly;
do not remove it.

The same bubble needs `max-width: 100%; min-width: 0`. Under `align-items: flex-end` a flex
item is sized to its content, so one long line in a `white-space: pre` block stretched the
bubble past both screen edges — `min-width: 0` is what actually lets it shrink and hand the
overflow to the `pre`'s own horizontal scroll.

## Thinking text

`thinking_delta` is captured and rendered (live while streaming, collapsed after), but the
API returns thinking blocks with **empty text** by default — `display: "omitted"` is the
default on current models and the CLI exposes no flag to request a summary. Measured
2026-09-02: 604 thinking blocks across 60 transcripts, zero with text. The rendering path is
therefore inert until the Agent SDK migration, where `setMaxThinkingTokens(n, 'summarized')`
turns it on. It degrades to nothing rather than an empty box, so it is safe to ship.

## Subagents

An `Agent` (older name: `Task`) tool call spawns a subagent whose traffic arrives
**in the same stream**, tagged `parent_tool_use_id`. Three sources describe one subagent,
all keyed by the Agent call's `tool_use` id:

| Source | Carries |
|---|---|
| `assistant` records with `parent_tool_use_id` | the subagent's own tool calls and text |
| `system` `task_started` / `task_progress` / `task_notification` | type, description, live tool name, tokens, duration, status |
| the `Agent` tool_use block itself | `subagent_type`, `description`, `prompt` |

`handleClaude` intercepts `parent_tool_use_id` records **before** every other branch. Without
that, the `o.type === 'assistant'` branch assigned the subagent's tools onto the parent's
current bubble — and being an assignment rather than an append, each subagent tool call
erased the last, so one chip flickered through the subagent's whole history.

Cards are indexed on the conversation (`c.agentIdx`), not the message, because a subagent's
records land several bubbles after the one that spawned it. `touchAgent()` repaints the
owning index.

Subagent `stream_event`s are not forwarded — only whole-message snapshots — so a subagent
produces **no** token deltas. Between its parent's `message_stop` and next `message_start`
the transcript would otherwise look finished; the running card is what fills that window.
`--forward-subagent-text` controls this forwarding and is on by default in 2.1.245.

### One turn, several `result` records

A turn that spawns a subagent ends with more than one `result`. They are not duplicates:
the first carries the subagent's `permission_denials` and its own leg's `duration_ms`, the
last carries `permission_denials: []`. Overwriting per record therefore left `metaDeny` set
with no denial text to explain the red, and reported only the final leg's duration. Denials
accumulate per run (deduped on `tool_use_id`), durations sum; both reset in `send()`.

### On disk

Subagent transcripts are **not** inline. They live in
`<sessionId>/subagents/agent-<id>.jsonl` with an `agent-<id>.meta.json` giving `agentType`,
`description` and `toolUseId` — that sidecar is what lets a reloaded chat label a card
`Explore` instead of `subagent`. The `isSidechain` guard in `parseTranscript` is a legacy
path for older transcripts that inlined them.

`usageStats` must **not** filter `isSidechain`: subagent records carry it as `true`, and
excluding them hid ~1,300 requests of real spend over 30 days. It walks the `subagents/`
subdirectories explicitly.

A finished subagent's result returns as a synthetic `user` turn wrapping a
`<task-notification>` XML block. `parseTaskNotification()` folds it into the card on the
message that spawned it; left alone it rendered as a message the user never sent.

## Run bar and resolved defaults

Model, effort and permission mode live in `.runbar` directly above the composer, not in
Settings — they need to be visible *while chatting*, and the previous placement made it
impossible to tell what was in force without opening a sheet. They were removed from
Settings rather than duplicated: two displays of one value drift apart.

Each chip shows the **effective** value, never the bare word "Default". `lib/defaults.js`
resolves what Default actually means, from three different sources because Claude Code
resolves each differently:

| Setting | Source | Currently |
|---|---|---|
| Model | observed from the newest transcript (`settings.json` has no model key) | Opus 5 |
| Effort | `~/.claude/settings.json` → `effortLevel` | xhigh |
| Permission mode | this app's `DEFAULT_PERMISSION_MODE`, which overrides `settings.json`'s `permissions.defaultMode` | acceptEdits |

A chip renders in accent when the value was explicitly chosen and stays muted when
inherited, so "did I pick this?" is answerable at a glance. `bypassPermissions` renders in
the danger colour. The picker marks the permission default with a `default for new chats`
badge.

`updateRunBar()` must be called wherever `updateHeaderMeta()` is — the model chip shows the
resolver's guess until a run reports the real model, and without the paired call it would
keep showing a stale value after the run corrects it.

## Message rendering

Tool calls and permission denials both collapse into a shared `.disclosure` control —
same shape, different accent — so a long agentic turn reads as a couple of summary rows
instead of pages of inline detail. The expanded view shows the *complete* tool input
(`fullInput()`), not the one-line summary used on the collapsed row; Bash commands are the
reason that distinction exists.

User messages render markdown too, via `renderMarkdown(text, { breaks: true })`. The
`breaks` option preserves single newlines, which matters for hand-typed text — without it
a typed list collapses into one paragraph.

The composer carries list markers onto the next line, driven by **`beforeinput` /
`inputType === 'insertLineBreak'`** — not by `keydown`. iOS software keyboards frequently
report `key: "Unidentified"` (keyCode 229) while composing, so an Enter check in `keydown`
works on a hardware keyboard and silently does nothing on a phone. `keydown` is still used
for submit-on-Enter, which only applies to hardware keyboards anyway. True live WYSIWYG (headings styled as you
type) would need a contenteditable editor; a `<textarea>` cannot style individual lines.

The thinking indicator is created **on submit** — `send()` calls `startAssistant(c)`
immediately after appending the user message — not on the first stream event ~1-3s later.
`startAssistant()` reuses that empty placeholder rather than appending a second bubble.

This was wrong once in a way worth remembering: `startAssistant()` was made reuse-capable
but the call in `send()` was never added, so the placeholder never existed and the delay
persisted while the code looked correct. Verify both halves of a two-part change.

The header shows model · effort · context% under the title. Context comes from the last
result event: prompt tokens plus both cache figures, against `modelUsage[model].contextWindow`.

## Usage vs errors

The banner is for blockers only — connection loss, a crashed run, an actual rate limit.
Usage information lives in Settings. On a subscription "extra usage unavailable (out of
credits)" is a permanent, actionless fact and must never occupy a banner.

## Downloads on iOS

**Never navigate to a download URL.** In a standalone PWA that replaces the app with iOS's
system document screen ("Open in …" / "More…"), which has no back affordance — the only
escape is force-quitting. An `<a href>` click does exactly this, however the anchor is
configured.

`downloadFile()` instead fetches the bytes, wraps them in a `File`, and calls
`navigator.share({ files })`. The share sheet opens *over* the app and dismisses back into
it. `AbortError` means the user dismissed the sheet and is not an error. Desktop browsers
fall through to a blob-URL anchor, which also never navigates.

Downloads are served with a real media type from `contentTypeFor()`, not
`application/octet-stream` — iOS picks which apps the share sheet offers based on it.

## iOS viewport

**Never set `apple-mobile-web-app-status-bar-style` to `black-translucent`.** It extends
the web view up under the status bar without extending its height, so the layout viewport
ends exactly one status-bar height above the physical screen bottom. Nothing can fill that
strip — `position: fixed; inset: 0` fills the *viewport*, and the viewport is the thing
that falls short. Measured on device with layout outlines: screen 932, viewport 873, top
inset 59, `.app` bottom at 870.

This cost four wrong fixes because the symptom (a fixed gap under the composer) looks
exactly like a keyboard-offset bug, and every viewport number the page can read is
self-consistent — `innerHeight`, `visualViewport.height` and `clientHeight` all agree on
873 and none of them know the screen is 932. It is only visible by outlining elements and
comparing against the physical screen edge, which is why the layout-outline toggle in the
settings sheet exists. **Reach for it early next time.**

**`.app` is `position: fixed; inset: 0` and must never be given an explicit height.**
Anchored top and bottom it cannot under-fill the viewport, so a gap is structurally
impossible. JS only ever raises `bottom`, and only for a real software keyboard
(`> 80px`, measured against `document.documentElement.clientHeight`, which the keyboard
does not change). Sub-threshold values are discarded, so the failure mode is "no gap"
rather than "phantom gap".

Three attempts failed before this, each leaving a persistent ~90px gap under the composer.
Do not reintroduce any of them:

1. `window.innerHeight - vv.height` as keyboard height — these can be *equal* while a gap
   still exists (measured on device: 873 and 873).
2. Calibrating against the tallest `vv.height` seen — one transient full-height reading
   poisons the baseline permanently.
3. Setting `height` from `innerHeight`/`vv.height` — the layout viewport can be taller
   than either, and the remainder shows as dead space below a top-anchored element.

The lesson: measure how much is *covered*, against a stable reference, and only ever
shrink from a state that already fills. Never compute the fill itself.

The scrim, drawer and both sheets are siblings of `.app`, not children — keep them there,
so any future `transform` on `.app` cannot trap their `position: fixed`.

The settings sheet reports the raw numbers (inner / visual / layout height, screen, safe
area, offset, computed keyboard, app bottom, standalone) because none of this can be
reproduced off-device — ask for those before theorising.

## Remember to restart the service

The server reads `public/` from disk per request, so client changes appear on reload —
but `server.js`, `config.js` and `lib/` are only loaded at process start. Editing an
endpoint and testing without `sudo systemctl restart aaa` produces a new UI
talking to an old API, which looks exactly like a broken feature (404s from routes that
"should" exist). Check `uptimeSeconds` in `/api/status` against file mtimes when a new
endpoint appears missing.

## Voice

None. The "Listen" button (`speechSynthesis` per assistant message) was removed —
it went unused — and replaced by a per-message **Copy** button. There is deliberately
no speech *input* either: the iOS keyboard's dictation mic does that better than the Web
Speech API would in a PWA.

## Copy message

Every user and assistant message with text gets a Copy button once it has finished
streaming. It copies `msg.text`, the markdown source, not the rendered HTML. The handler
lives in the **synchronous capture-phase** transcript listener alongside `.code-copy`, so
`writeText` runs in the same turn as the tap; moving it into the async listener makes
Safari reject the clipboard write.

## Deployment

See `docs/install.md`. The short version for the Tailscale provider:

```bash
sudo cp deploy/aaa.service /etc/systemd/system/   # edit User= and WorkingDirectory= first
sudo systemctl daemon-reload && sudo systemctl enable --now aaa
tailscale serve --bg --yes --https=443 http://127.0.0.1:3120
```

`tailscale serve` must be run once manually — this server never shells out to change
Tailscale's configuration. Never use `funnel`: identity headers are absent on Funnel traffic,
so it would fail closed anyway, but don't rely on that as the only guard.

## Testing

No test framework. `node tools/check-auth.js` covers the access providers (forged and
expired tokens, algorithm swaps, lockout thresholds, cross-site requests); run it after any
change under `lib/auth/`. For UI work under the tailscale provider, a ~20-line local proxy
that injects the identity header lets a browser reach the app without Tailscale.

```bash
AAA_PORT=3199 AAA_WORKSPACE_DIR=/tmp/ws AAA_AUTH_PROVIDER=tailscale \
  AAA_ALLOWED_USER=you@example.com node server.js &
curl -s -H "Tailscale-User-Login: you@example.com" localhost:3199/api/status
```

Use `--model haiku` in chat requests while testing to keep costs down.

Not yet verified — needs the real device: iOS standalone launch, home-screen install,
keyboard/safe-area behaviour, WebKit rendering.

## Cross-device sync

- `lib/uistate.js` owns `data/ui-state.json`. Two counters: `rev` (anything) and `metaRev`
  (chat list only). **Do not merge them** — a device's own push reply absorbs `rev`, and a
  pin made elsewhere was then never reloaded (caught by the two-device harness).
- `setSessionMeta` bumps only when name/group/archived/pinned actually change. `runs.js`
  writes launch settings every turn; bumping on those reloads every device per message.
- Client: `pushTabs` diffs against `sync.base`; `adoptRemote` skips tabs while a push is
  queued (`sync.tabTimer`) or it would rebase the local change away. Nothing pushes before
  the first `pullSync` (`sync.ready`).
- `renderTabs()` calls `saveTabs()` on every repaint; that is safe only because `pushTabs`
  is a no-op when the diff is empty. Keep it that way.

## Settings sheet

One sheet, three `.set-page`s (`main`, `notify`, `dev`) switched by `showSettingsPage()`.
v68: "Branch this chat" moved to the inspector's Context pane (v80: the context popover) — Settings holds only global
settings now.
Developer-only material — session ID, build stamps, viewport, doctor, layout outlines —
goes on `dev`, not `main`.

## Background run grace close

`armBgGrace()` in `lib/runs.js` must be called wherever a background run can end up with no
tasks — not only from `background_tasks_changed`. A background shell's terminal
`task_notification` arrives *after* the empty task list (and after the first run's grace
close), so routing it opens a new background run. Without the arm in `routeMessage`'s
`bgOwned` branch that run lives until restart, and the chat shows "agent running" forever.

## Turn notifications settle (v63)

`scheduleTurnPush()` in `lib/runs.js` replaces the direct push in `finishTurn()`. Background
agents hand back one at a time, each waking Claude for a turn, so pushing per turn spammed
(one chat: 9 agents, 18 pushes in 40 s). Rules: skip if the turn was watched (decided
at turn end — the finished run has no subscribers by the time the timer fires); skip while
any non-`local_bash` task runs; otherwise wait `TURN_PUSH_SETTLE_MS` (8 s) and push only if no
turn is open or queued. Follow-up turns start within the same second the previous one ends
(measured on that transcript), so 8 s is ample. Trade-off: if agents finish and Claude never
follows up, that chat gets no "replied" push.

## Chat screen (v68, Notebook redesign)

**Work log** (`regroupTurn` / `groupTurnAt` in `app.js`). A turn is a user message and
everything up to the next one. **Every assistant message with text stays visible** (v72):
each is an `.answer`, and its own `.tools/.agents/.think` hide under `log-closed`. Only nodes
with no text (pure tool calls) get `work-hidden` (collapsed) or `work-open` (expanded). v68–v71
kept only the *last* text visible and folded the rest, which hid instructions Claude wrote
mid-turn: measured across the 40 latest chats, 262 turns hid text, 44 of them over 300
characters. **Claude's prose is never folded; only the work around it is.** A `button.worklog[data-turn]`
sits before the turn's first rendered node. **Grouping is DOM-only**: `c.messages` and
`nodes` are untouched, so `paintAt`, click handlers and `jumpTurn` address messages as
before. Hooks: `renderActive` (all turns), `appendMessage` and `paintAt` (that turn),
`setStreamingUI` (last turn — this is what flips "Working" to "Worked" when a turn ends).
`live` is `c.streaming || c.current` on the last turn; `current` covers the moment between
send and the first stream event. **Never folded:** a permission card without a decision.
Expanded turns are `c.openTurns` (in memory). Counts: `TOOL_KIND` maps tool names; edits
count distinct paths; Task/Agent calls count via `msg.agents`, not as tool calls.

**Class-name trap:** a global `.live` rule (the tab status dot) exists. The work log's live
state is `.wl-live` — reusing `.live` turned the whole line into a blue oval.

**Tool snapshots merge by id** (`handleClaude`, `assistant` branch). The SDK emits one
`assistant` snapshot **per content block**, not cumulative: traced 2026-10-03 with two
`echo` calls — two snapshots of the same message id, the second holding only `echo two`.
Replacing `msg.tools` dropped earlier calls from the live view (pre-v68 bug). Entries carry
`id` from `content_block_start`; a snapshot fills the matching entry or appends.

**Status strip** (`paintStatusStrip`, v73; replaced v68's floating black "now pill", which
read as jarring): a flat line on the composer's top edge, working / waiting / agent from
`runStatus()`. **Shown only when what it points at is off-screen** (`stripTarget` →
`offscreen`): the unanswered prompt while waiting; the live work-log line while working —
and never while working with `state.atBottom`, since the streaming reply itself is then in
view even if a long turn pushed the live line off the top. Re-evaluated on transcript scroll
(rAF-throttled). Hidden when "Show run status" is off or the blur is showing. Tap: waiting →
`promptTarget()`, otherwise Activity. Contrast on `--surface-2`: amber 4.90:1 light / 7.32:1
dark, muted 5.35 / 5.51. Verified live 2026-10-04 (Haiku run: `sleep 20` then a question).

**Inspector** = the old task sheet (`#todoSheet`), split into `.ipane[data-pane]` sections:
`activity`, `plan`, `tasks`, `context`. `openTodoSheet(pane)` remembers `inspector.pane`.
The background-task list moved here (`#iaBg`); `#bgBanner` stays in the DOM, always hidden.
`saveHandover(btn)` / `continueInNewChat(btn)` serve both the 80% banner and the Context
pane. `#forkBtn` moved here from Settings (same id, same handler).

**Header**: `#chatFolder` and `#headerMeta` live in `.crumb`. v80: a project chat's crumb is
`projTagHtml()` (blue short name, grey place in the chain — the same helper as sidebar rows,
tiles and the Inbox); a loose chat's is its folder as plain grey text. No folder icons.
`#headerMeta` is short ("45% context") and toggles `#ctxPop` (`setCtxPop`), the popover that
replaced the inspector's Context pane in v80: meter, figures, Continue (labelled "New chat in
chain" for project parts — same `openContinue` sheet), Save handover, Branch. Absolute figures
are in the popover and the `title` attribute. `#planStrip` paints from `c.todos.claudePlan`; the active
chat's todos now load on switch and reload ~1.2 s after a `TaskCreate`/`TaskUpdate`.

**Composer**: `.composer-box` holds the textarea and `.composer-bar` (attach, `#runbar`
chips, send). `.run-chip-k` labels are hidden; chips show values only, with `aria-label`s.

**Tab strip retired in v69**, replaced by the open-chats grid (below).

## Open chats and desktop columns (v69)

**Grid** (`#chatGrid`, `paintGrid`, `openGrid`): the same `tabs` array as before, drawn as
cards. `renderTabs()` still runs everywhere it did — it keeps the header count
(`#chatsCount`) and an open grid current, and still calls `saveTabs()` — but forces
`#tabStrip` hidden; the strip's markup and drag handlers are left in place, inert. Cards
sort waiting-first, then tab order. A card for a tab not yet loaded draws from
`sessionCache` (folder, time) and has no snippet: loading each open chat for a preview would
cost a transcript fetch per card. Snippets strip markdown (`lastSaid`).

**Chat list**: an **Open** section (visible tabs, in tab order) comes first and those chats
are excluded from Pinned and the date buckets; skipped while searching, filtering or showing
archived. Row subtitle is `folder · relative time`.

**`folder` in `/api/sessions`**: `lib/sessions.js` imports `inferFolder`/`folderMatchers`
from `public/folder.js` (pure module, shared). Computed when a transcript is (re)parsed, so
it rides the existing mtime+size cache. Cold parse of 597 transcripts: 4.56 s with it,
4.67 s without (measured 2026-10-03), i.e. no measurable cost. Known limit: a folder name with
a space is cut at the space (`projects/Contractor`), inherited from `folder.js`'s segment
pattern.

**Desktop (`DESKTOP_MQ`, min-width 1024px)**: CSS docks `.drawer` (`--list-w`, default 300px;
resizable since v100) and `.todo-sheet` (`--insp-w`, default 360px) and insets `.app` between them; JS keeps them `.open`. `closeDrawer()` and
`closeSheet()` leave them open on desktop, and neither opens the scrim. The inspector button
toggles `body.insp-off`. `applyDocking()` runs at the end of `boot()` and on media-query
change. Other sheets become centred (`translate(-50%, …)`).


## Projects (v70)

A **project is a chain of chats** about one piece of work. The user starts new chats to manage
context; each becomes the next part and carries the handover, open tasks and brief forward.

**What a project is.** A folder in the projects folder. No project store. The brief is that
folder's `CLAUDE.md`; its H1 is the name. Folders moved to the archive folder keep their
chats, matched by folder name, and show under "Archived projects".

**Off until switched on** (`lib/settings.js`). Settings → Projects asks for the two folder
names (default `projects` and `projects-archive`, one level under the workspace, not hidden,
different from each other), creates both, and saves `data/settings.json`
(`POST /api/projects/setup`). `projectSettings()` is read on every call, so no restart.
Turning it off hides the UI only — folders and chat metadata stay, so turning it back on
restores everything. While off: `listProjects()` returns `{ enabled: false }` and empty
lists; the client strips `project`/`part`/`side`/`prevSession` from the chat list as it
arrives (`withoutProject`), hides the Projects switcher button and ⋯ → Project…, and opens
on Chats. `AAA_PROJECTS_DIR` (and optionally `AAA_ARCHIVE_DIR`, default `<dir>-archive`)
override the file and lock the switch on. The setting reaches other devices through
`/api/ui-state` (`projects`, with a rev bump), and the device keeps the last known value in
`localStorage` (`aaa.projects`) so the first paint is right. Folder inference
(`public/folder.js`) counts two levels only under the two project folders, so its matchers
are rebuilt when they change and the server's summary cache key includes them. A chat pointing at a folder in neither area is listed under `missing`
so it is never stranded. Server: `lib/projects.js`; routes under `/api/projects` in `server.js`.

**Membership is chat metadata** (`setSessionMeta` → `applyProjectPatch`, pure and tested):
`project`, `part`, `side`, `prevSession`, plus `loose` ("don't suggest"). Joining numbers
the chat `max(part)+1`; a side chat takes the latest part's number. Re-sending the same
project keeps the number, so a second device repeating the call is harmless. These bump
`metaRev`. Parts are numbered **when a chat joins**, so an old loose chat added late becomes
the newest part — deliberate: numbering by creation time would renumber parts under the user.

**Chats still run from the workspace root.** Transcripts live under the cwd's slug
(`config.js` `sessionDirFor`), so a per-project cwd would split history. Instead the first
message carries a header line (`projectHeader`): project, folder, brief path, code folders.
It goes **last** in the message, like attached files — first, it became the derived title.
`substantiveText()` strips it from titles. Claude reads the brief with its own tools.

**How chats join, without filing:**
- **Start there** — project page → Start Part 1 / Continue / Side chat. The new chat holds
  `joinProject` until it has an id; `rekey()` → `joinProject()` records it.
- **Continue** — the Continue sheet (below). Records `prevSession`.
- **Suggestions** — a loose chat whose `folder` (v69 inference) has an owner gets "Add to
  X?" with Add / Always / ×. Owners (`folderOwners`): `<projects>/<id>` → `<id>`; a
  `~/projects/x` path → the brief that names it most (**a tie is no owner**: one brief may name
  another project's repo in passing); a learned mapping overrides. **Always** writes `data/projects.json` and files matching loose chats
  **oldest first**, so a folder of past chats gets parts in the order the work happened (v71;
  v70 filed newest first and numbered them backwards). Later ones are filed when
  `/api/projects` is next read (`applyMappings`, idempotent).
- **Project…** in a chat row's ⋯ menu joins, moves or leaves by hand (replaces Set group…).

**The Continue sheet** replaces "New chat" in the context banner and the inspector's
"Continue in a new chat". Tickable: handover, open tasks (moved, via the existing
`seedTodos` / `flushPendingTodos` migrate), project brief (the header chip), save to workspace.
Shows now → estimated start. **Every figure is an estimate and labelled so**: brief = bytes
÷ 4, tasks = chars ÷ 4, handover = a flat 2.5k (`HANDOVER_EST`). The handover still lands
**unsent** in the composer (§ Handover). In a project the run goes through
`/api/projects/:id/continue` and the new chat joins as the next part.

**Project tasks** on the project page are the open tasks of every chat in the project,
fetched per chat and labelled by part. No project task store.

**UI.** The drawer's first view is Projects: cards (hot ones first: Answer, then Working),
"+ New" (the project dialog: a new folder, or one already in the projects folder), Loose chats with suggestions, Archived projects. The
project page (`#projPage`) is a full-screen layer on the phone (z-index 7: over the header,
under scrim and sheets — at 12 it covered its own Continue sheet) and the middle+right
columns on desktop. The chat crumb shows "Project · Part N" and opens the page.

**Folder names with spaces** (`projects/Contractor Agreement Review`):
`public/folder.js` treats a space as part of a name only where the tool does — a file tool's
path, or inside quotes / after `\` in a shell command — so `cat projects/a/x projects/b/y`
is still two folders.

**Last lines (v71).** Each part in the chain, and each project card, shows the last thing
Claude said: live text when the chat is open on this device, else `lastLine` from
`/api/sessions` (`lastLineOf()`: last assistant text, code blocks dropped, markdown
flattened, headings end their own sentence, 160 chars). Computed with the cached summary,
so free on cache hits; sent only for project chats.

**First load (v71).** The list was blank for ~0.75 s warm and ~4.6 s after a restart, which
read as broken. Now: the server warms the summary cache at start-up and shares parses in
progress (`summaryFor`); the client shows "Loading chats…", and after 2.5 s says the first
load after a restart takes a few seconds; projects are fetched alongside the chat list, not
after it; and overlapping `refreshSessions()` calls merge into one follow-up (boot fired
four).

**Editing the chain (v72).** Each part and side chat on the project page has ⋯: Move up /
down, Make it a side chat (sits beside the part before it) / Make it a part (joins the end),
Remove from project. The chain is renumbered 1..n after every change
(`POST /api/projects/:id/order`, pure `renumberParts` in `lib/sessions.js`); side chats move
with their part, and "continued in Part N" stays true because it is worked out from
`prevSession` when drawn. **Removing sets `loose: true`** (so does "No project" in ⋯ →
Project…), or an Always rule would file it straight back.

**v73 — one-off chats, actions, drag.** "Side chat" is renamed **one-off chat** in every
user-facing string; identifiers, API fields and sidecar keys keep `side`.
One-off chats render in their own section below the chain, with a one-line explanation,
instead of nested under parts. Project actions are New chat in chain / Open most recent /
New one-off chat, each with a sub-line saying what it does. **Drag to reorder** the chain
uses the shared `dragList(host, { item, onDrop, onSettle })` helper (also the chat list's
Open cards): a grip drags at once; on touch a 350 ms hold on the row also drags; the click
ending a drag is swallowed (capture-phase listener); `paintProjectPage` / `paintSessions`
return early while `dragBusy(host)` and repaint in `onSettle`. Listeners sit on the stable
parent (`#ppBody`, `#sessionList`) because the lists are re-rendered. The tab strip's own
drag code is dead (the strip is permanently hidden) and was left alone.

**v73 — Continue sheet.** Each option states its mechanism; "What happens" is generated
from the ticks (`contSteps`) and shows progress while running (`job.running.step`). The
wording rests on: the handover runs **on the old session** in plan mode, so it adds one turn
to that transcript; tasks move on first send (`/api/todos/transfer` `move`); the brief is a
one-line pointer, not the file. Disabled-ness is tracked with `.cont-item.off`, not
`input.disabled` — inputs are all disabled while running, which must not zero the estimate.

**Not built:** per-project cwd (ruled out above).


## Managing projects (v92)

"+ New" used to offer only chat-less folders from the cached list, and nothing could
create a folder, so work with no folder yet couldn't become a project. Design: the picker
stays inside the projects folder (a project is still a folder there); Link = re-point and
Merge; Delete = **unlink only**; Rename = name **and** folder. Every write needs Projects
switched on (`areas()` throws otherwise, and the routes answer 400).

- **The folder sheet** (`openFolderSheet(mode)`: `new` / `link` / `merge`) fetches
  `/api/projects/folders` every time it opens. New folder: name → `slug`, or with `AAA_PROJECT_DOMAINS` set,
  name + domain chip → `NN--slug` (`folderNameFor`; no domains means no Domain row; the client preview duplicates the slug rule, the server's is the truth),
  stub brief written with `wx`, `mkdir` not recursive.
- **One relink path.** Rename, Link and Merge all move chats with `relinkChanges` (pure,
  tested) → `relinkSessions` (one sidecar write), then `moveMappings` and `moveSteps`. Merge
  offsets parts by the target's top part, so one-offs keep sitting beside the same part.
  Only Rename rewrites `todoFile` paths: Link and Merge don't move a folder.
- **Steps follow.** The project list is `data/chat-tasks/project--<id>.md`: renamed, or on
  merge appended through `mutateList` (`key: null`, so bodies travel; `assignIds` re-ids
  clashes). A `steps: project--<old>` pointer on a loose chat is rewritten too.
- **Workspace writes are confined**: `areaPath()` = configured folder + one `isValidProjectId` name,
  re-checked with `resolveInWorkspace` and required to sit directly in the area. Nothing deletes.
  Remove unlinks chats (`loose: true`) and drops rules; the Steps file stays in app storage.
- **Archived folders without chats aren't listed** (`listProjects`), so archiving a chat-less
  project closes its page.
- Not rewritten: paths written inside notes (briefs, plans, handovers). The UI says so.
- **v93 dialogs.** All project forms share `#projDialog` (`openProjDialog({ title, lede, body,
  go, danger, cancel, submit })`): it borrows `.cont-sheet` / `.cont-tile` / `.set-card`, and
  a `submit` that throws keeps the dialog open with the message in `#pdErr`. The project ⋯ is
  `#ppPop` (`.ctx-pop` look), placed by `setPpPop()` under `#ppMenu`. Folder and file icons
  come from `complete.js` `ICONS`, so Files, the dialogs and the `@` menu can't drift apart.
- **`closeDrawer()` closes dialogs** (v93). Every navigation calls it; before, it dropped the
  scrim and left any open dialog stranded on screen. Anything that opens a dialog *and then*
  navigates must open the dialog last (the post-merge Archive offer does).

## Project status (v97)

A status per project, set in the app and kept in the workspace; no tracker sync.

- **The store is the brief's `**Status:**` line.** There's no app-side copy, so there's
  nothing to drift: `describe()` reads it on every project list, which means an edit in
  any editor shows up on the next refresh. **The editor is the second writer**: the app re-reads
  the brief and rewrites only that one line (`withStatus`), never a cached copy.
- **States are parsed, not stored as keys.** `readStatus` matches five labels (On
  track, At risk, Off track, On hold, Complete) case-insensitively at the start of the line,
  then an optional `—`/`–`/`-`/`:`, then the note. A word boundary is required: "Completed in
  May" is free text. Free text ("Phase 1 MVP in progress") gives `state: null`,
  which means no pill and the text kept as the note. The labels are the ones common project
  trackers use, so a later sync maps one to one.
- **Where a new line goes** (`withStatus`): it replaces the first Status line, so a `**Status:**`
  further down the body is left alone. Otherwise it goes after the last line of the first
  `**Key:**` run under the H1, else after the H1, else at the top (after any frontmatter).
  Setting No status deletes the line. A folder with no brief gets the stub first (`wx`).
- **Note**: one line, at most 200 characters (`cleanNote`, matching the input's `maxlength`).
  A longer note typed in an editor is shown in full but cut to 200 on the next save from the app.
- **UI**: on project cards the pill appears only when no running or answer chip is showing,
  because those need action and the status doesn't. On the project page, the pill and note sit
  under the H1, and tapping them opens the dialog. ⋯ → Status… opens the same dialog. The
  state chips reuse `.pd-domain`, so the shared `#pdBody` click handler only repaints the New
  project preview when `pd.mode === 'new'`.
- **`projectHeader()` carries a set state** (`Status: On hold — …`), so a new chat in the
  project knows it's paused. Free text is left out of the header.

## Where a chat opens (v75)

- **`stashView` must read `scrollTop` before moving the children out.** Emptying the
  scroller clamps it to 0; v72–v74 read it after, so every restored chat landed at the top.
  `atBottom` is measured from geometry there, not `state.atBottom` (scroll events lag).
- **`switchTo` sets `c.landing`** before the chat counts as seen: `'prompt'` (unanswered
  card) → `promptTarget`; `'reply'` (`c.unread` or shared `isUnread`) → `replyStart`, the
  first assistant text after your last message; else the saved position or the bottom.
  Valid 8 s (`landingUntil`), so the server copy replacing the device copy re-lands.
- **`settleScroll`** applies it now, on the next two frames, on `document.fonts.ready`, at
  350 ms and 1.2 s — clamped to the real max each time — and is cancelled by any
  touchstart / wheel / pointerdown / keydown in the transcript (which also clears
  `c.landing`). `stopMomentum` toggles `overflow-y` first: inference that this stops an iOS
  fling that would otherwise ignore the set; not verified in WebKit.
- "Show earlier messages" calls `renderActive({ land: false })` and keeps its own offset.
- Verified 2026-10-04 headless (Chromium): restore mid-thread, restore bottom, unread reply
  lands with its first line 12 px from the top, waiting prompt in view.

## Speed and the device copy (v72)

Measured first (4x CPU throttle as a rough phone proxy): switching back to a loaded chat
247–537 ms because `renderActive()` rebuilt every node; every switch refetched the whole
list and pushed shared prefs; ~387 KB of static files re-downloaded per launch (no
validator, no compression); `getSession` re-parsed per open (60–200 ms); boot waited on
`/api/ui-state` → `/api/status` → runs → list, in series.

- **Kept transcripts.** `switchTo` → `stashView(from)` moves the chat's DOM into a fragment
  with its `nodes` and scroll; `renderActive` → `restoreView(c)` reattaches it. Rebuilt
  instead when `c.viewStale` (set wherever painting is skipped for a background chat:
  `paintAt`, `paintSoon`, `appendMessage`, `regroup*`) or the message list was replaced.
  `openSession` stashes *before* showing "Loading chat…", or the spinner would be kept.
  Verified live: a chat that finished while off screen shows its new text on return.
- **`switchTo`** writes the on-screen chat locally (`writeLocalPrefs`) and moves the drawer
  highlight (`markActiveRow`); no list fetch, no shared-prefs push.
- **Device copy** (`public/store.js`, IndexedDB `aaa-cache`): `sessions`,
  `projects`, and the 15 most recently opened transcripts (`t:<id>`, LRU in `recent`). It
  holds the server's shapes, so builds never migrate it. Boot paints the list from it before
  any network (`paintFromDevice`); `openSession` paints a stored transcript at once and
  `revalidateSession` replaces it only if `lastModified` moved and nothing happened in it
  here (`fromCache` / `fromCacheLen`); a turn started from a stale copy resyncs when it ends.
  Open tabs are prefetched once, 3 s after the first list (`prefetchTabs`). Every call
  fails soft: no storage means pre-v72 behaviour. With the API held 3 s: list painted in
  0.24 s, a chat in 60 ms.
- **Server:** `getSession` parse cache (`parsedSession`, 12 entries, keyed by
  mtime+size+subagents-folder mtime); static files get a weak ETag → `304`, and gzip for
  text (app.js 257 KB → 78 KB). The shell stays network-first in `sw.js`.
- `paintFolder` caches the inferred folder per chat until it grows.

## Header, side columns and iPad (v72)

- **Header** is a grid: controls and crumb on one row (`list · menu · crumb · inspector ·
  ⋯`), the title on its own row at full width, up to two lines, then the plan strip.
  `.title-wrap` is `display: contents`. Run status keeps its signals but restyled: a faint
  wash and a 2 px accent line on the bottom edge (moving while working, pulsing while
  waiting) instead of a 22% tint. Reduced motion stops the movement.
- **Side columns** (≥ 1024 px): `#listBtn` toggles `body.list-off` (chat list), the inspector
  button toggles `insp-off`; both remembered per device in `localStorage`
  (`aaa.panels`), applied by `loadPanels()` before `boot()`.
- **New chat** (was "New conversation" until v80) sits above the Projects / Chats / Agents switcher.
- **iPad + Magic Keyboard** (inference, not reproducible off-device): the shortcut bar is
  shorter than `KEYBOARD_MIN_PX`, but iOS scrolls the layout viewport to keep the composer in
  view, and `.app` (fixed to the layout viewport) lost its header off the top.
  `applyViewport()` now pins `.app` to the visual viewport (`top = offsetTop`, `bottom =
  covered`) whenever `offsetTop > 0` and not pinch-zoomed. Settings ▸ Viewport shows
  "Pinned to visible area" for checking on the device.

## Chat folder indicator (v62)

`public/folder.js` (pure, tested by `tools/test-folder.js`) infers the folder a chat works
in from its tool inputs; `paintFolder()` shows it in `#chatFolder` under the tab strip. It is
**inferred, not a working directory** — every chat's cwd is `WORKSPACE_DIR`. Rules: one vote
per tool call per folder; the two Projects folders (when Projects is on) count two levels,
other workspace top folders one, the upload folder none (loose files for every chat land
there); relative paths count only under the Projects folders; outside the workspace,
`~/<a>/<b>`, dot-folders skipped; fewer than 3 votes → the workspace.
Reloaded chats only carry the 120-character tool label, which still keeps the path or the
leading `cd`. Checked against the 15 newest chats of a real deployment: every build chat named its
project, chit-chat fell back to the workspace root. Repainted from `renderActive()`, the assistant
snapshot handler and once `/api/status` arrives (it needs `workspaceDir`).

## Background commands are not agents (v61)

A Bash call Claude backgrounds (`run_in_background`, or one moved to the background at its
timeout) is a live task of type `local_bash` for as long as the process runs. A script that
starts dev servers never exits, so the chat stayed "agent running" indefinitely — correctly
by the SDK's level signal, wrongly by its label (a script that started a project's
dev servers). `bgLabel()` now says "command running" when every live task is
`local_bash`, and the `#bgBanner` lists each task with a Stop button →
`/api/tasks/stop` → `handle.stopTask()`. Measured with a live Haiku run: type string is
`local_bash`; `stopTask` kills the process and the empty `background_tasks_changed` follows
within ~3 s. The session still counts as busy while a command runs, so it isn't reaped:
reaping would kill the command anyway, just silently.

## Chat list rows and Open cards (v73)

- **Rows**: time on the title line (`shortWhen`); line 2 is the project tag (folder icon,
  short name in accent, Part N / One-off) or the working folder, and wraps to two lines.
  The drawer is 300px at ≥1024px, so the old single ellipsised line cut "Part N · time".
- **`.session i` became `.session > i`.** The old descendant rule also matched the todo pill,
  pin and live dot (all `<i>`), forcing `display: block` — the open-tasks pill drew as a
  full-width bar under the title. Pre-existing; surfaced by the new row layout.
- **`runStatus(undefined)` is the active chat's status** (default parameter). Rows for chats
  not loaded on this device must pass `'idle'` themselves — `sessionRowHtml` does.
- **Open cards**: grip, status rule (accent working, amber waiting), × → `closeTab(key)`,
  which drops the chat back into Today / Yesterday… Drag → `moveTab` + `saveTabs`, so order
  syncs. Eviction over `MAX_TABS` still takes the *first* idle tab (`addTab`), so a chat
  dragged to the top is the first evicted — known, not yet changed.

## Inbox (v74)

Everything waiting on the user: **prompts** from any live chat, answered in place, and **unread
replies**. First segment of the drawer switcher, with a count; the count also badges the
drawer and list buttons.

- **Prompts**: `GET /api/inbox` → `pendingInbox()` (`lib/runs.js`), every live session's
  `pending` map with the same fields as the `permission` SSE event, plus `createdAt` /
  `expiresAt`. In memory: a restart ends the SDK sessions too, so nothing is lost that could
  still be answered. Cards use `permissionHtml(msg)` and the shared `permAction()` — the
  transcript's handler was lifted out so both behave identically. Fetched on the 30 s sync
  poll, on foreground, and (debounced) on any `permission` / `permission_decided` event.
- **Unread**: `ui-state.seen = { floor, at: { id: iso } }`. **Stamped by the server's clock**
  (`PUT /api/ui-state { seen: { ids } }` → `applySeen`) — unread is transcript mtime > seen,
  both from this host, so a phone with a drifting clock can't hide or invent replies. 5 s
  slack for the transcript's last write after "done". Newest 200 kept (`clampSeen`); the
  newest dropped stamp becomes `floor`. **First run sets `floor` = now**, so it doesn't open
  with every past chat. Marked seen on `switchTo`, on turn end while on screen, on
  foreground. A chat with a pending prompt is listed once, as the prompt.
- **Limit**: chats driven from the terminal (tmux `claude`) change too, so they show as
  unread replies until opened in the app. Inference: correct by the rule, possibly noisy.
- Verified live 2026-10-04: Haiku asked a question via `AskUserQuestion`, answered from the
  Inbox card, Claude received a real tool result and replied; the chat appeared as unread
  and cleared on open.

## Hubs, quick switcher and the chain sheet (v77)

- **Wide screens (≥1024px) move the list, not re-render it.** `placeList()` appends the
  search row, `#sessionList` and `#archToggle` into `#hubBody`; below 1024px they go back
  into the drawer. Listeners travel with the nodes, so every view renderer and click handler
  stays shared. `applyDocking()` calls it on boot and on every crossing of 1024px.
- **`#hub`** is the project page's layer (z 7), earlier in the DOM so `#projPage` stacks on
  top; Back on a project or agent page reopens the hub it came from. `switchTo()` closes the
  hub, so any path that opens a chat leaves it. Opening a hub closes the project page.
- On wide screens the view buttons open the hub (`openHub(view)`); `body.hub-on` is what
  highlights the current one, so the sidebar shows no selection while you are in a chat.
- **`#openSwitch`** is painted from `renderTabs()` and `paintSessions()`. It hides empty
  unsent `new-N` chats. Drag uses `dragList` with the grip (mouse) or a hold (touch).
- The Chats hub draws Open as tiles (`openTileHtml`, shared with the phone grid); the phone
  drawer keeps the v73 Open cards.
- **Every full-height screen carries a `.list-toggle`**; `paintListBtn()` updates all of them,
  and one document-level click handler toggles `body.list-off`. v80: the sidebar has its own
  (`.drawer-toggle`, top-left of the list) and the main column's copies show **only while the
  list is hidden**, in the same top-left spot. Likewise `#inspClose` (beside the inspector's
  tabs) hides the inspector and `#todoBtn` shows only while it is hidden. The open-chats grid
  button (`#menuBtn`) also shows on wide screens only while the list is hidden. Phone and iPad
  portrait are unchanged.
- **Tile last lines:** `listSessions()` ships `lastLine` for project chats, agent runs and any
  chat modified in the last 7 days (`RECENT_LINE_MS`). Needs a restart to take effect.
- **Chain sheet:** state lives in `proj.cont.want` (`handover`, `brief`); tiles are buttons with
  `role="radio"`/`"switch"` and `aria-checked`. Handover defaults off (Claude
  picks up context from the folder). The workspace-save option was removed from this sheet only;
  `/api/chat/handover/save` still serves the context popover.
- **Sheets at ≥768px are centred dialogs** (opacity/scale, `visibility` delayed on close so the
  hidden dialog can't take clicks). The inspector (`.todo-sheet`) is excluded.

## Live-preview composer (v78)

- **`public/editor.js`** builds the composer on CodeMirror 6 and returns a **textarea-shaped
  facade** (`value`, `selectionStart/End`, `setSelectionRange`, `focus`, `blur`, `hasFocus`,
  `addEventListener`). `el.input` is that facade, so `complete.js`, drafts, `continueList()`
  and the send path are unchanged. Setting `value` does not fire `input` (as a textarea);
  user edits do (`Programmatic` annotation separates them). `value =` replaces only the span
  that differs and puts the caret at the end.
- **Loaded with a top-level `await import('./editor.js')`** in `app.js`. If the bundle fails,
  the `<textarea>` stays and the app works as before (verified with the bundle 404'd).
- **Enter goes through CodeMirror's keymap**, which on iOS also receives the software
  keyboard's Enter (`insertParagraph`), so `composerEnter(shift)` in `app.js` decides: the
  `@`/`/` menu owns it while open; Shift or Mod+Enter sends (v86: every device); plain
  Enter runs `continueList()`, else inserts a newline. A `keydown` already `defaultPrevented` (the
  autocomplete's capture listener) is swallowed at `Prec.highest` so it can't also send.
  The textarea's own `beforeinput` list handler is skipped when the editor is active.
- **Live preview** is a `ViewPlugin` over the syntax tree: headings, bold, italic, strike,
  inline code, `==highlight==`, `[[wikilinks]]` (alias shown), links, quotes, callouts, fenced
  code, bullets and tappable task boxes. Markers are hidden except on lines the selection
  touches, and only while focused. No toolbar, by design.
- **Parser** is `@lezer/markdown` + GFM + two inline extensions in `editor.js` (Highlight with
  the same flanking rules as `~~strike~~`; WikiLink). Callouts are detected per blockquote
  with `CALLOUT_RE`.
- **`public/mdsyntax.js`** holds the patterns both the composer and `md.js` use
  (highlight, wikilink, callout header, callout families), so they can't drift. `md.js`
  now renders `==highlight==` (`span.md-hl`), `[[wikilinks]]` (`span.md-wiki`, not
  navigable yet) and callouts (`div.callout.callout-<family>`, family from a fixed map —
  never raw input). `tools/audit-md.js` covers all three, including attack payloads.
  Corpus check 2026-10-04: 0 of 6,658 past messages render differently (every past `[[`
  and `==` was inside inline code).
- **CSS:** composer rules are scoped with `#input` to outrank CodeMirror's injected base
  theme (monospace font, dotted focus outline). The editor's class is set through
  `EditorView.editorAttributes`, because CodeMirror rewrites the root's `class`.
- **Rebuild the bundle:** `cd vendor/codemirror && npm ci && sh build.sh`. npm on this host
  has `omit=dev`, which is why the packages are `dependencies`, not `devDependencies`.

## v87: structure keys in the composer

- **Tab never leaves the box** (`tabKey()` in `editor.js`, bound at `Prec.highest`). Without
  a binding the browser moved focus out — reported on an iPad. List item: `indentList()` nests
  it under the item above, to that item's **text column** (2 for `- `, 3 for `1. `), or Shift+Tab
  steps out to the parent's indent. Children move with the item; a moved numbered item
  renumbers (1 as a first child, previous sibling + 1, parent + 1 on the way out). First item
  at its level: no change. Code block: four spaces, or (de)indent selected lines. Anything
  else: swallowed, no change. The `@`/`/` menu still claims Tab first (capture phase).
- **Leaving a block** with nothing after it — no line to put the caret on was the "can't get
  below a code block" report:
  - Enter at the end of an **opening** fence with no closing fence inserts the closing one
    (`closeFence()`), so a block is never left open by accident.
  - **Down arrow** at the end of a trailing code block or quote, or a **click below it**,
    adds a line after it (`leaveBlock()`); an unclosed fence gets its closing fence first.
    `.cm-md-tail` (set through `editorAttributes` as a function of the view) pads the
    content by one line so there is somewhere to click.
- **Quote styling only on `>` lines.** `@lezer/markdown` takes a "lazy" line typed after a
  quote into the Blockquote; `md.js` renders it outside. Styling followed the parser, so the
  quote looked inescapable.
- **`continueList()`** (app.js): carries `- [ ] ` on for tasks (it used to carry `- ` and an
  empty task line never ended the list), carries `> ` on for quotes, does nothing inside a
  code block (facade `inCode()`), and an empty nested item steps out a level (facade
  `indentList(-1)`), as Obsidian does.
- Verified headless (Chromium) at 1180 and 390: 27 checks each, 0 page errors. Not WebKit:
  the iPad's hardware Tab and the tap-below path are **inferred** to match — confirm on device.

## v88/v90: Shift+Return and on-screen keyboards

- **v91:** `keySends()` also requires `modifierHeld()` — a Shift/Control/Meta keydown seen
  (window, capture) and not yet released. The iPad's on-screen keyboard still sent on v90, so
  the height test can't be relied on; iOS's auto-shift sets `shiftKey` on Return without a
  Shift keydown (inference). Tested by dispatching a bare `shiftKey` Enter: sends on v90,
  newline on v91. If a hardware keyboard ever stops sending on Shift+Return, check that
  WebKit fires the modifier's own keydown.

- **v90 supersedes v88's rule on phones:** `keySends()` returns false when `phone`
  (`coarse` and shorter screen side < 600) — no key sends there at all, only the button
  (2026-10-05, after v88 still sent on the iPhone's second Return; which path fired is
  unknown). Elsewhere it is v88's `softKeyboard()` rule, below, renamed.
- `softKeyboard()` (app.js): `coarse` and `state.viewport.keyboard > KEYBOARD_MIN_PX` (a real
  on-screen keyboard; the Magic Keyboard's pill is under the threshold). While true, Shift
  doesn't send, in both `composerEnter()` and the input's keydown listener. Mod+Return still
  sends. Cause **inferred** from an iPhone report (iOS's auto-capitalisation shift arriving
  as `shiftKey`). Note: CodeMirror defers Enter on iOS and replays it without Shift, so on
  iOS the send comes from the app's own keydown listener, not the `Shift-Enter` keymap entry.
- Verified headless with a faked `visualViewport` (on-screen keyboard / pill only / desktop).

## v79: slash output, paint-first lists, highlight tokens

- **Local slash commands** (`/context`, `/usage`, `/recap`…) are answered by the CLI as ONE
  `assistant` message with `model: "<synthetic>"` and no `stream_event` deltas (verified with
  the SDK directly, 2026-10-04). `handleClaude()` renders those whole; a bare "No response
  requested." stays hidden. In the transcript the answer is a `system/local_command` record
  wrapping `<local-command-stdout>`, and the command a user record of `<command-name>` tags:
  `parseTranscript()` turns them into an assistant message and a `/cmd args` user message
  (`localCommandOutput`, `commandTyped`). Corpus check: 647 transcripts, 0 messages lost,
  only command lines and outputs added.
- **Lists paint first.** `refreshSessionsOnce()` paints from memory at once, then fetches the
  chat list plus whatever the view needs (`loadProjects`, `refreshAgentData` = agents +
  `/api/tasks`) in parallel and repaints only if `listSig` changed. `renderAgentsView` never
  awaits `/api/tasks`; it reads `liveTasks`. Projects and agents are prefetched once after
  launch.
- **`sendJson` gzips** bodies over 1 KB when accepted, and a 200 GET carries a sha1 ETag with
  `Cache-Control: no-cache` (stored, always revalidated — never served stale) and answers
  `304` on a match. Non-GET and errors stay `no-store`. The service worker passes `/api/`
  straight through, so the browser cache does the revalidation.
- **Enter:** `composerEnter(shift, mod)` — v86: Shift+Enter or Mod+Enter sends on every
  device; plain Enter is a newline (desktop to match iPhone/iPad; v79 sent on Enter on
  desktop). The textarea fallback's keydown uses the same rule.
- **iPad hardware keyboard:** `applyViewport()` counts any covered strip ≥ 8px while typing,
  and sets `.app.kb-hw` (64px under the composer) when typing on an iPad (coarse, ≥768px)
  with nothing reported, for the floating shortcut-bar pill. Inferred; confirm on device.
- **Highlight tokens** (`:root` in the v79 block of `app.css`): `--sel-bg`/`--sel-ring`
  (selected: inset 1.5px accent ring, drawn inside so scrolling lists can't clip it),
  `--wait-bg`/`--wait-line`, `--work-line`, `--panel-bg`. Hover and press stay
  `--surface-2`. No left bars and no outlines for selection; the only
  left rules left are your own messages (Notebook ruled quote) and markdown quotes.

## v80 consistency rules

- **One project tag:** `projTagHtml(projId, where)` everywhere a chat shows its project. Don't
  hand-build `s-proj` spans.
- **Buttons:** primary is accent fill (`.new-btn`, `.cg-new`, `.ctx-btn`); secondary is
  `.mini-btn` — surface, 1px border, accent text. No beige fills on buttons (inputs keep
  `--surface-2`).
- **Unread:** bold title plus the blue "new reply" flag or dot; titles stay ink, never blue.
- **"Chat", not "conversation"**, in UI text.
- **Quick tips** (`tipsHtml()`) open in `#tipsPop` above the composer — from the blank chat's
  "Quick tips" link (`landingHtml()`, `[data-tips]`) or ⋯ → Quick tips (`#tipsBtn`). v81: a
  popup, not always shown (tiring for an experienced user). Outside tap, Escape or
  composer input closes it. The send-key line follows `(pointer: coarse)`, the same test
  `sendKeyDown` uses.
- **Done steps** fold with no marker; the ▾ appears inline only while unfolded (a standalone
  marker wrapped to its own line). `.step-head` doesn't wrap.

## v82: composer load and service worker registration

- **The composer can silently be a plain textarea** if `import('./editor.js')` fails; it is
  decided once at start-up, for every chat, until the app reloads. v82 retries once (fresh
  URL — some engines cache a failed import) and Developer → Environment shows **Message box**.
  A failed `vendor/cm6.js` keeps its URL, so the real defence is in `sw.js`:
- **`sw.js` serves the cache on any 5xx.** Tailscale Serve returns 502 while the service
  restarts; network-first used to pass that through as if it were the file.
- **Register the service worker even if `load` has fired.** app.js has a top-level `await`,
  so the module can finish after `load`; a bare load listener never ran (v78–v81: fresh
  installs had no SW). Check with `navigator.serviceWorker.getRegistration()` on a clean
  profile, not on a device that already has one.

## v84: scrolling traps

- **Never leave a horizontal scroller's vertical axis at the implied `auto`.** `overflow-x:
  auto` computes `overflow-y` to `auto`; a pixel of overflow then makes the element catch
  vertical swipes on iOS instead of letting the chat scroll. Set `overflow-y: hidden` on
  anything that should only scroll sideways (`.code-block pre`, `.tool-detail pre`,
  `.perm-plan pre`).
- **Put height caps on the scroller, not its flex parent.** `#input .cm-scroller` carries
  `max-height: 34vh` itself; on `.cm-editor` alone, iPad Safari let the scroller grow past it.


## v89: Mermaid diagrams

- **`md.js` never emits SVG.** It tags a *closed* ```` ```mermaid ```` fence with a `mermaid`
  class and nothing else, so the `audit-md.js` allowlist still holds. `public/diagram.js`
  draws it afterwards from a `MutationObserver` on `document.body`, which covers every
  `renderMarkdown` call site (bubbles, plan, steps, agent results, notes) without wiring each.
- **Unclosed fences stay code.** `extractFences` records `closed`; a block still streaming
  would fail to parse on every token.
- **Cache key is palette + source**, and a hit is applied synchronously in the observer
  callback (before paint). Bubbles repaint via `innerHTML` per streamed token; without the
  sync hit, every finished diagram would flash back to source. Code/Diagram choice is kept
  per source across repaints.
- **`securityLevel: 'strict'`, `htmlLabels: false`.** Source is model output. Verified: no
  `on*` attributes, `javascript:` values, `<script>`, `<img>` or `<foreignObject>` survive.
- **Lazy-loaded, not in `SHELL`.** `public/vendor/mermaid.min.js` is 5.5 MB (1.6 MB gzipped);
  injected as a `<script>` on the first diagram; the service worker's network-first `put`
  caches it after that. Rebuild: `cd vendor/mermaid && npm ci && sh build.sh` (copies the
  IIFE dist file; the ESM build is 200+ chunks).
- **Sizing:** fit to the bubble but never below 60% scale (`MIN_SCALE`), then scroll sideways.
  Natural size panned on desktop too; Mermaid's default shrank labels to nothing on a phone.
  Gantt is pinned to `useWidth: 800` — it otherwise sizes to the screen and its date axis
  overlaps at 390px.
- **`look: 'classic'`, `useGradient: false`, `dropShadow: 'none'` (v96).** Mermaid 12's default
  "neo" look strokes nodes with a gradient that fades out (a half border) and adds a grey drop
  shadow even in dark mode.
- Theme comes from the app's CSS variables (`theme: 'base'`), redrawn on a
  `prefers-color-scheme` change. The composer (CodeMirror) does not preview diagrams.

## v94: full-screen diagram viewer

- **Zoom by resizing, not `transform: scale`.** The viewer sets the SVG's `width`/`height` and
  moves it with `left`/`top`, batched per animation frame. A scaled layer can be rasterised
  and blur vector text in WebKit (inference); a resized SVG is redrawn sharp.
- **The viewer copy gets its own ids** (`uniqueIds`: `mmd-N` → `mmd-N-full`, not followed by a
  digit). Otherwise `url(#…)` arrow markers resolve to the inline copy, which may be hidden.
- **Pointers own touch pinch; `gesture*` events only serve the iPad trackpad.** iOS fires
  both for a touch pinch; handling both would square the zoom, so gesture events are ignored
  while two pointers are down.
- **Viewer buttons act on `pointerup`, not `click`.** Chromium swallows the click of a tap that
  lands while a flick is settling (reproduced headless: × did nothing after a fast drag).
  `click` is handled only when `detail === 0` (keyboard).
- Keys are taken on `window` in the capture phase with `stopImmediatePropagation`, so Esc
  and arrows don't also reach the app's own handlers underneath.
- **No pinch inline.** It would fight the chat's scrolling and page zoom; a tap opens full screen.

## v95: drag to reorder everywhere

- **One helper, `dragList()`, for lists and tile grids.** Grid mode is detected at drag start
  (any sibling on the same row); a grid drops by reading order and marks the slot with
  `.drop-before/.drop-after` on a tile, because a line element would take a grid cell and
  reflow. A single column (phone tiles, Projects in the drawer) uses the list's drop line.
- **The iPad fix is the Steps-grip pattern** (the one drag confirmed on a real iPad): grips
  always visible (no hover-only), ≥22×28px, `touch-action: none`, and `preventDefault()` plus
  pointer capture on the grip's `pointerdown`. Draggable items also get
  `-webkit-touch-callout: none`. The previous failure cause is inferred, not observed.
- **Two kinds of order.** Open chats = the shared tab order (`moveTab`), so the sidebar, drawer
  cards, hub tiles and phone grid always agree. Everything else = `orders` in ui-state
  (`lib/uistate.js`, allowlisted keys `pinned`, `projects`, `inbox-asks`, `inbox-unread`,
  `oneoff:<projectId>`; ≤60 keys, ≤300 ids) applied by `public/order.js` `applyOrder`:
  unknown ids first in default order ("new on top"), then the saved sequence. A drop saves
  the whole visible list. Also cached in localStorage (`aaa.orders`), and donated
  once to a server that has none (first run after the restart).
- Several `dragList` registrations may share a host (`ppBody` has the chain and the one-offs);
  each matches its own `item` selector and `listDrag` is global, so only one drag runs.
- Drag is off while searching (no `data-drag-id` rendered): a filtered list has no order.
- Tests: `tools/test-orders.js` (clamp, patch, applyOrder). Headless e2e ran against a copy of
  the app in `/tmp` with its own `data/`, so production's tabs and orders were never touched.

## v96: equal-specificity overflow trap

- **`.set-card { overflow: hidden }` beats any single-class scroller defined earlier in
  `app.css`.** A `set-card` that must scroll needs a two-class selector (`.set-card.pd-list`).
  The project dialog's folder list was clipped to ~6 of 20 rows by this until v96.

## Open chats, sync and loading (v99)

**Open-chat marker.** `OPEN_MARK` (the grid icon) plus `.is-open` (faint tint) on any element
carrying `data-om="<id> [<id>…]"`, built by `omAttrs(ids)`: history/search rows (not the Open
section itself), chain parts, one-offs, Inbox cards (question and decision), project cards
(any chat open). `applyOpenMarks()` runs from `saveTabs()`, so every change to the open set
repaints the marks by class toggle. `openIds()` goes through `shownTabs()`.

**`shownTabs()`, not `tabs.filter(tabVisible)`**, wherever the open set is drawn. It is empty
until `sync.tabsKnown`: boot races the first `pullSync()` against `TABS_WAIT_MS` (1.5 s)
unless `aaa.tabsSyncedAt` is under 2 minutes old (`localTabsFresh`). Stamped on
every adopted tab set and every pull that found nothing new.

**Boot no longer adds running chats as tabs** — only those with an item in `/api/inbox`
(`boot-waiting`). This reverses the 2026-10-01 "the tab returns when a launch finds it still
running": that was the "closed chat reopens" report (2026-10-07).

**`freshen(c, { force })`** brings a chat in memory up to the server: forced from `openTab`,
`openSession`'s in-memory path, `visibilitychange`, and a `turn`/`done` sync event for an open
chat. Skips while streaming, reconnecting, resyncing, or with an unanswered permission card
(device-only). Replaces messages only when the signature (count, last role, last text length,
permission cards excluded) or title differs, so an unchanged chat keeps your place.
`c.knownModified` is the server `lastModified` this copy reflects.

**Sync races (both found by the v99 tests).**
- `adoptRemote` with a push queued (`sync.tabTimer`) **holds** the tabs in `sync.heldTabs`;
  `pushTabs` applies them when it has nothing to send. Dropping them (pre-v99) lost another
  device's change, because `sync.rev` was already advanced.
- `putUiState` bumps `sync.epoch` again in `finally`, so a pull that overlapped the push is
  discarded. The race test passes with and without this; it is kept on reasoning, not proof.

**Live sync.** `lib/uistate.js` `announce(type, data)` / `onSyncEvent(fn)`; `rev` from
`bumpRev` and from `updateUiState` when it changed, `turn` from `Run.emit` for
`done`/`permission`/`permission_decided`. `/api/sync-events` relays them; events carry no
state. Client: `openSyncStream()` at the end of `boot()` and on `visibilitychange`.

**Tab log.** `logTab(op, id, src)` → `localStorage['aaa.tabLog']` (20 entries);
sources `open`, `close`, `remote`, `missing`, `over-cap`, `boot-waiting`. Shown in Settings →
Developer. Ask for a screenshot of it before theorising about the next ghost tab.

**Verification harness (v99).** Kept outside the repo. Pattern: isolated copy on its
own port with a copy of `data/`, header-injecting proxy with an optional `DELAY` per request
(CDP throttling does not apply to service-worker fetches, which made v98 look faster than it
is), Playwright routes to fake `/api/status` runs and `/api/inbox` items.

